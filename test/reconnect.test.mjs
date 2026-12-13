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
 * An agent that asks one question per run, each with the id `ask-1`, and succeeds after the last
 * answer. `outage(method)` runs before each call and returns "lost" to fail it with a 502, or
 * "landed" to fail it after Backstage handled it.
 * @param {import("node:test").TestContext} t
 * @param {{ questions: string[], outage: (method: string) => "lost" | "landed" | undefined, onForm?: (question: string) => any }} options
 */
async function askingAgent(t, { questions, outage, onForm = (question) => ({ action: "accept", content: { "ask-1": `answer to ${question}` } }) }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  /** @type {string[]} */
  const forms = [];
  /** @type {string[]} the answers Backstage accepted, each with the question it was for */
  const accepted = [];
  const open = () => questions[accepted.length];
  const status = () => (open() ? "needs_input" : "succeeded");
  const view = () => ({ id: "ag_ask", status: status(), openQuestions: open() ? [{ questionId: "ask-1", runId: `run-${accepted.length}`, question: open() }] : [] });
  /** @template T @param {string} method @param {() => T} handle */
  const call = async (method, handle) => {
    const failure = outage(method);
    const result = failure === "lost" ? undefined : handle();
    if (failure) throw new BackstageError("POST", `/agents/ag_ask ${method}`, 502, "Bad Gateway");
    return /** @type {T} */ (result);
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ ({
      createAgent: async () => ({ id: "ag_ask", status: "queued" }),
      getAgent: () => call("getAgent", view),
      reply: (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => call("reply", () => void accepted.push(`${open()}: ${answer}`)),
      async *events(/** @type {string} */ id, /** @type {number} */ after, /** @type {AbortSignal} */ signal) {
        // One status event per run so far; like Backstage, the stream then stays open while a question waits.
        for (let seq = Math.max(after, 0) + 1; seq <= accepted.length + 1; seq++) {
          yield { seq, runId: `run-${seq - 1}`, event: { type: "agent.status", status: seq <= questions.length ? "needs_input" : "succeeded" } };
        }
        if (open()) await new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    }),
    acp: () => /** @type {any} */ ({ notify: () => {}, request: async (/** @type {string} */ method, /** @type {any} */ params) => (forms.push(params.message), onForm(params.message)) }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  /** Runs one turn, skipping the waits between retries. @param {string} text */
  async function prompt(text) {
    let settled = false;
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).finally(() => (settled = true));
    turn.catch(() => {});
    for (let i = 0; i < 200 && !settled; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.runAll();
    }
    assert.ok(settled, "the turn never ended: the thread would stay in Working");
    return turn;
  }
  return { prompt, forms, accepted };
}

/** Fails the first call of `method`, and every call in the next `more` calls. @param {string} method @param {"lost" | "landed"} how */
function downAt(method, how, more = 2) {
  let left = -1;
  return (/** @type {string} */ called) => {
    if (left < 0 && called === method) return (left = more), how;
    return left > 0 ? (left--, /** @type {const} */ ("lost")) : undefined;
  };
}

test("a question is still asked when Backstage is down as the bridge reads it", async (t) => {
  const agent = await askingAgent(t, { questions: ["Q1"], outage: downAt("getAgent", "lost") });
  assert.deepEqual(await agent.prompt("Ask"), { stopReason: "end_turn" });
  assert.deepEqual(agent.forms, ["Q1"]);
  assert.deepEqual(agent.accepted, ["Q1: answer to Q1"]);
});

test("an answer given while Backstage is down reaches the agent once it is back, without a second form", async (t) => {
  const agent = await askingAgent(t, { questions: ["Q1"], outage: downAt("reply", "lost") });
  assert.deepEqual(await agent.prompt("Ask"), { stopReason: "end_turn" });
  assert.deepEqual(agent.forms, ["Q1"]);
  assert.deepEqual(agent.accepted, ["Q1: answer to Q1"]);
});

test("an answer Backstage accepted before the 502 is not posted to the next run's question", async (t) => {
  const agent = await askingAgent(t, { questions: ["Q1", "Q2"], outage: downAt("reply", "landed") });
  assert.deepEqual(await agent.prompt("Ask"), { stopReason: "end_turn" });
  assert.deepEqual(agent.forms, ["Q1", "Q2"]);
  assert.deepEqual(agent.accepted, ["Q1: answer to Q1", "Q2: answer to Q2"]);
});

test("an answer sent as a message while Backstage is down reaches the agent once it is back", async (t) => {
  /** @type {string[]} the calls that fail next, in order */
  const failing = [];
  const agent = await askingAgent(t, { questions: ["Q1"], outage: (method) => (method === failing[0] ? (failing.shift(), "lost") : undefined), onForm: () => ({ action: "cancel" }) });
  await agent.prompt("Ask");
  failing.push("getAgent", "reply");
  assert.deepEqual(await agent.prompt("typed"), { stopReason: "end_turn" });
  assert.deepEqual(failing, []);
  assert.deepEqual(agent.accepted, ["Q1: typed"]);
});

test("an outage that outlasts the retries fails the turn instead of leaving it in Working", async (t) => {
  const agent = await askingAgent(t, { questions: ["Q1"], outage: downAt("reply", "lost", Infinity) });
  await assert.rejects(agent.prompt("Ask"), /returned 502/);
});
