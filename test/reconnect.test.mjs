// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

for (const disconnect of ["eof", "error"]) {
  test(`reconnect survives a failed status fetch after stream ${disconnect}`, async (t) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-reconnect-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const agent = { id: "ag_reconnect", status: "running", branch: "cloud-agent/reconnect" };
    let streams = 0;
    let reads = 0;
    /** @type {number[]} */
    const cursors = [];
    /** @type {any[]} */
    const updates = [];
    const bridge = createBridge({
      config: { backstageUrl: "", token: "", stateDir, repo: "alaborderie/cloud-agent-runner-sandbox", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
      client: /** @type {any} */ ({
        createAgent: async () => agent,
        getAgent: async () => {
          if (++reads === 1) throw new TypeError("fetch failed during Backstage restart");
          return agent;
        },
        async *events(/** @type {string} */ id, /** @type {number} */ after) {
          cursors.push(after);
          if (++streams === 1) {
            yield { seq: 1, runId: "run-1", event: { type: "assistant.message", text: "Before restart" } };
            if (disconnect === "error") throw new TypeError("terminated");
            return;
          }
          if (disconnect === "error" && streams === 2) return;
          yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "waiting", futureField: true } };
          yield { seq: 3, runId: "run-1", event: { type: "agent.wake", childId: "ag_child" } };
          yield { seq: 4, runId: "run-1", event: { type: "assistant.message", text: "After restart" } };
          agent.status = "succeeded";
          yield { seq: 5, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
        },
      }),
      acp: () => /** @type {any} */ ({ notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update) }),
    });
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    assert.deepEqual(await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Reconnect proof" }] }), { stopReason: "end_turn" });
    assert.ok(cursors.length >= 2);
    assert.ok(cursors.slice(1).every((cursor) => cursor === 1), "reconnect starts after the persisted event");
    const text = updates.map((u) => u.content?.text ?? "").join("");
    assert.equal(text.match(/Before restart/g)?.length, 1);
    assert.equal(text.match(/After restart/g)?.length, 1);
    assert.match(text, /ag_reconnect succeeded/);
  });
}

/**
 * One agent whose first run asks `ask-1` and whose second run succeeds, behind a Backstage that
 * fails calls with 502. As in the plugin, an answer is stored before the response, a second
 * answer gets 409, and the next run can ask its own `ask-1`.
 * @param {import("node:test").TestContext} t
 * @param {{ replies?: ("lost" | "stored" | "storedLate")[], failedReads?: number, asksAgain?: boolean, down?: boolean, onElicit?: () => any }} options
 *   `replies`: what each failing POST /reply does with the answer; `down`: every reply fails
 */
function restartingBackstage(t, options) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-question-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const unavailable = (/** @type {string} */ path) => new BackstageError("POST", path, 502, "Bad Gateway");
  const replies = [...(options.replies ?? [])];
  let failedReads = options.failedReads ?? 0;
  let run = 1;
  let storeAfterRead = false;
  // Ends a turn that a failed test left running, so the test process can exit.
  let closed = false;
  t.after(() => (closed = true));
  /** @type {any[]} */
  const log = [];
  const status = (/** @type {string} */ value) => log.push({ seq: log.length + 1, runId: `run-${run}`, event: { type: "agent.status", status: value } });
  const current = () => log.at(-1).event.status;
  /** @type {string[]} answers the plugin stored, with the run they answer */
  const stored = [];
  const store = (/** @type {string} */ answer) => {
    stored.push(`run-${run}: ${answer}`);
    run++;
    status(options.asksAgain && run === 2 ? "needs_input" : "succeeded");
  };
  const calls = { reply: 0, questions: 0 };
  status("needs_input");
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ ({
      createAgent: async () => ({ id: "ag_1", status: "queued" }),
      getAgent: async () => {
        if (failedReads-- > 0) throw unavailable("/agents/ag_1");
        const open = current() === "needs_input" ? [{ questionId: "ask-1", runId: `run-${run}`, question: `Question of run ${run}?` }] : [];
        const agent = { id: "ag_1", status: current(), openQuestions: open };
        if (storeAfterRead) (storeAfterRead = false), store("no");
        return agent;
      },
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        calls.reply++;
        const failure = options.down ? "lost" : replies.shift();
        if (failure === "stored") store(answer);
        if (failure === "storedLate") storeAfterRead = true;
        if (failure) throw unavailable(`/agents/${id}/reply`);
        if (current() !== "needs_input") throw new BackstageError("POST", `/agents/${id}/reply`, 409, "not needs_input");
        store(answer);
      },
      stop: async () => null,
      /** Stays open until the agent is terminal, as the plugin's stream does. */
      async *events(/** @type {string} */ id, /** @type {number} */ after, /** @type {AbortSignal} */ signal) {
        for (let cursor = Math.max(after, 0); !signal.aborted; ) {
          if (closed) throw new BackstageError("GET", `/agents/${id}/events`, 404, "the test is over");
          if (cursor < log.length) yield log[cursor++];
          else if (current() === "succeeded") return;
          else await new Promise((resolve) => setImmediate(resolve));
        }
      },
    }),
    acp: () =>
      /** @type {any} */ ({
        notify: () => {},
        request: async () => {
          calls.questions++;
          return options.onElicit ? options.onElicit() : { action: "accept", content: { "ask-1": run === 1 ? "no" : "yes" } };
        },
      }),
  });
  /** Runs one turn, advancing the bridge's retry pauses; a turn that never settles fails. */
  const prompt = async (/** @type {string} */ sessionId, /** @type {string} */ text) => {
    /** @type {{ value?: any, error?: Error } | null} */
    let outcome = null;
    bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).then(
      (value) => (outcome = { value }),
      (error) => (outcome = { error }),
    );
    for (let i = 0; i < 2_000 && !outcome; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
    return /** @type {{ value?: any, error?: Error }} */ (outcome ?? { error: new Error("the turn never settled") });
  };
  const open = async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId;
  return { bridge, calls, stored, open, prompt };
}

/** @type {{ name: string, options: Parameters<typeof restartingBackstage>[1], stored: string[], posts: number, questions: number }[]} */
const outages = [
  { name: "an answer that never reached Backstage is sent again", options: { replies: ["lost", "lost"] }, stored: ["run-1: no"], posts: 3, questions: 1 },
  { name: "an answer stored before the 502 is not sent to the next run's question with the same id", options: { replies: ["stored"], asksAgain: true }, stored: ["run-1: no", "run-2: yes"], posts: 2, questions: 2 },
  { name: "an answer still being stored at the retry does not fail the turn", options: { replies: ["storedLate"] }, stored: ["run-1: no"], posts: 2, questions: 1 },
  { name: "a question that cannot be read yet is asked once Backstage is back", options: { failedReads: 3 }, stored: ["run-1: no"], posts: 1, questions: 1 },
];
for (const { name, options, stored, posts, questions } of outages) {
  test(`Backstage restart: ${name}`, async (t) => {
    const backstage = restartingBackstage(t, options);
    const outcome = await backstage.prompt(await backstage.open(), "Ask first");
    assert.deepEqual(outcome, { value: { stopReason: "end_turn" } });
    assert.deepEqual(backstage.stored, stored);
    assert.deepEqual(backstage.calls, { reply: posts, questions });
  });
}

test("Backstage restart: an answer typed as a message after a dismissed question is sent again", async (t) => {
  const backstage = restartingBackstage(t, { replies: ["lost"], onElicit: () => ({ action: "cancel" }) });
  const sessionId = await backstage.open();
  await backstage.prompt(sessionId, "Ask first");
  assert.deepEqual(await backstage.prompt(sessionId, "keep it"), { value: { stopReason: "end_turn" } });
  assert.deepEqual(backstage.stored, ["run-1: keep it"]);
});

test("a Backstage that stays down fails the turn instead of leaving the thread in Working", async (t) => {
  const backstage = restartingBackstage(t, { down: true });
  const outcome = await backstage.prompt(await backstage.open(), "Ask first");
  assert.match(outcome.error?.message ?? "", /reply returned 502/);
});

test("Stop while an answer waits for Backstage ends the turn and sends no answer", async (t) => {
  const backstage = restartingBackstage(t, { down: true });
  const sessionId = await backstage.open();
  const turn = backstage.prompt(sessionId, "Ask first");
  for (let i = 0; i < 1_000 && backstage.calls.reply < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  backstage.bridge.onNotification("session/cancel", { sessionId });
  const posts = backstage.calls.reply;
  assert.equal(posts, 2, "the bridge was sending the answer again");
  assert.deepEqual(await turn, { value: { stopReason: "cancelled" } });
  assert.equal(backstage.calls.reply, posts);
});
