// @ts-check
// A question and its answer survive a Backstage restart, where calls fail with a 502 for a while.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

/**
 * An agent whose first two runs each ask one question. As in the plugin, question ids restart at
 * `ask-1` in each run, an answered question is no longer open, and answering starts the next run.
 * `down(call)` says how a call fails: "lost" before Backstage took it, "stored" after.
 * @param {import("node:test").TestContext} t
 * @param {(call: "getAgent" | "reply") => "lost" | "stored" | null} down
 * @param {(question: string) => any} [onElicit]
 */
async function start(t, down, onElicit = (question) => ({ action: "accept", content: { "ask-1": `answer to ${question}` } })) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-restart-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  /** @type {any[]} */
  const log = [];
  /** @type {string[]} */
  const answers = [];
  /** @type {string[]} */
  const asked = [];
  const state = { run: 1, status: "running", posts: 0 };
  let wake = () => {};
  const publish = (/** @type {any} */ event) => (log.push({ seq: log.length + 1, runId: `run-${state.run}`, event }), wake());
  const setStatus = (/** @type {string} */ status) => ((state.status = status), publish({ type: "agent.status", status }));
  const agent = () => ({
    id: "ag_1",
    status: state.status,
    openQuestions: state.status === "needs_input" ? [{ questionId: "ask-1", runId: `run-${state.run}`, question: `question ${state.run}` }] : [],
  });
  /** @template T @param {"getAgent" | "reply"} call @param {() => T} effect @returns {Promise<T>} */
  const backstage = async (call, effect) => {
    const failure = down(call);
    const result = failure === "lost" ? null : effect();
    if (failure) throw new BackstageError(call, "/agents/ag_1", 502, "Bad Gateway");
    return /** @type {T} */ (result);
  };
  const client = {
    createAgent: async () => (setStatus("needs_input"), { id: "ag_1", status: "queued" }),
    getAgent: () => backstage("getAgent", agent),
    reply: (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      state.posts++;
      return backstage("reply", () => {
        answers.push(`${agent().openQuestions[0].question}: ${answer}`);
        state.run++;
        setStatus(state.run === 3 ? "succeeded" : "needs_input");
      });
    },
    stop: async () => null,
    // Stays open after the last event, as the plugin's stream does until the agent is terminal.
    async *events(/** @type {string} */ id, /** @type {number} */ after, /** @type {AbortSignal} */ signal) {
      for (let cursor = Math.max(after, 0); ; ) {
        if (signal.aborted) throw new Error("aborted");
        if (cursor < log.length) yield log[cursor++];
        else if (state.status === "succeeded") return;
        else {
          await new Promise((resolve, reject) => {
            wake = () => resolve(undefined);
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
      }
    },
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ (client),
    acp: () =>
      /** @type {any} */ ({
        notify() {},
        request: async (/** @type {string} */ method, /** @type {any} */ params) => (asked.push(params.message), onElicit(params.message)),
      }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  /** Runs a turn to its end, or reports that it hangs with nothing left to wait for. */
  const turn = async (/** @type {string} */ text, /** @type {() => void} */ each = () => {}) => {
    /** @type {any} */
    let outcome = "stuck in Working";
    let settled = false;
    const settle = (/** @type {any} */ value) => ((outcome = value), (settled = true));
    bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).then((r) => settle(/** @type {any} */ (r).stopReason), (e) => settle(e.message));
    for (let i = 0; i < 100 && !settled; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      each();
      t.mock.timers.tick(1_000);
    }
    return outcome;
  };
  return { turn, bridge, sessionId, answers, asked, state };
}

/** Fails calls of one kind `times` times. @param {string} kind @param {"lost" | "stored"} how @param {number} times */
const failing = (kind, how, times) => (/** @type {string} */ call) => (call === kind && times-- > 0 ? how : null);

const BOTH_ANSWERED = ["question 1: answer to question 1", "question 2: answer to question 2"];

for (const [name, down] of /** @type {const} */ ([
  ["the question cannot be loaded", failing("getAgent", "lost", 3)],
  ["the answer does not reach Backstage", failing("reply", "lost", 3)],
  ["Backstage stores the answer but its response is lost", failing("reply", "stored", 1)],
])) {
  test(`the thread carries on by itself when ${name}`, async (t) => {
    const world = await start(t, down);
    assert.equal(await world.turn("Ask twice"), "end_turn");
    assert.deepEqual(world.asked, ["question 1", "question 2"], "each question is asked once");
    assert.deepEqual(world.answers, BOTH_ANSWERED, "each question gets its own answer");
  });
}

test("an answer typed as a message survives the restart", async (t) => {
  let dismiss = true;
  /** @type {ReturnType<typeof failing>[]} */
  const down = [];
  const world = await start(
    t,
    (call) => down.map((fail) => fail(call)).find(Boolean) ?? null,
    (question) => (dismiss ? { action: "cancel" } : { action: "accept", content: { "ask-1": `answer to ${question}` } }),
  );
  assert.equal(await world.turn("Ask twice"), "end_turn");
  dismiss = false;
  down.push(failing("getAgent", "lost", 2), failing("reply", "lost", 2));
  assert.equal(await world.turn("answer to question 1"), "end_turn");
  assert.deepEqual(world.answers, BOTH_ANSWERED);
});

test("the turn fails instead of hanging when Backstage does not come back", async (t) => {
  const world = await start(t, failing("reply", "lost", Infinity));
  assert.match(await world.turn("Ask twice"), /returned 502/);
  assert.deepEqual(world.answers, []);
});

test("Stop while the answer waits for Backstage sends no answer afterwards", async (t) => {
  const world = await start(t, failing("reply", "lost", 1));
  const outcome = await world.turn("Ask twice", () => {
    if (world.state.posts === 1) world.bridge.onNotification("session/cancel", { sessionId: world.sessionId });
  });
  assert.equal(outcome, "cancelled");
  assert.equal(world.state.posts, 1);
});
