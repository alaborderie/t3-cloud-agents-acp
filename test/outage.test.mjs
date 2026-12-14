// @ts-check
// A question and its answer while Backstage is down, for the cases test/lifecycle.test.mjs does
// not model: a question id that comes back, Stop, an outage with no end, and an answer sent as
// a message.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

const AGENT = "ag_outage";
const badGateway = () => new BackstageError("POST", `/agents/${AGENT}/reply`, 502, "Bad Gateway");
const text = (/** @type {string} */ value) => [{ type: "text", text: value }];

/**
 * A Backstage whose agent asks `questions`, one per run and each with the id `ask-1`, as the
 * runner numbers them, then succeeds. `onReply` runs before a reply is stored, and `afterReply`
 * once it is; either can throw.
 * @param {import("node:test").TestContext} t
 * @param {{ questions: string[], answers?: (string | null)[], onReply?: (attempt: number) => void, afterReply?: (attempt: number) => void }} options an answer of `null` dismisses the question
 */
async function start(t, { questions, answers = [], onReply, afterReply }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let run = 1;
  let attempts = 0;
  let stopped = false;
  let over = false;
  t.after(() => (over = true));
  /** @type {string[]} */
  const stored = [];
  /** @type {string[]} */
  const asked = [];
  /** @type {any[]} */
  const updates = [];
  const status = () => (stopped ? "stopped" : run <= questions.length ? "needs_input" : "succeeded");
  const agent = () => ({
    id: AGENT,
    status: status(),
    openQuestions: run <= questions.length ? [{ questionId: "ask-1", runId: `run-${run}`, question: questions[run - 1] }] : [],
  });
  const client = {
    createAgent: async () => ({ id: AGENT, status: "queued" }),
    getAgent: async () => agent(),
    /** @param {string} id @param {string} questionId @param {string} answer */
    async reply(id, questionId, answer) {
      attempts++;
      onReply?.(attempts);
      if (status() !== "needs_input") throw new BackstageError("POST", `/agents/${id}/reply`, 409, "not needs_input");
      stored.push(`${questions[run - 1]} ${answer}`);
      run++;
      afterReply?.(attempts);
    },
    stop: async () => void (stopped = true),
    /** One event per run: the status it ended with. @param {string} id @param {number} after @param {AbortSignal} signal */
    async *events(id, after, signal) {
      for (let seq = Math.max(after, 0) + 1; ; seq++) {
        while (seq > run && !signal.aborted && !over) await new Promise((resolve) => setImmediate(resolve));
        if (signal.aborted || over) throw new DOMException("This operation was aborted", "AbortError");
        const last = seq > questions.length;
        yield { seq, runId: `run-${seq}`, event: { type: "agent.status", status: last ? "succeeded" : "needs_input" } };
        if (last) return;
      }
    },
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ (client),
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update),
        request: async (/** @type {string} */ method, /** @type {any} */ params) => {
          const answer = answers[asked.length];
          asked.push(params.message);
          return answer === null ? { action: "cancel" } : { action: "accept", content: { "ask-1": answer } };
        },
      }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  return {
    bridge,
    sessionId,
    stored,
    asked,
    updates,
    attempts: () => attempts,
    /** Sends a prompt and runs the retry pauses until its turn settles. @param {string} value @returns {Promise<any>} */
    async prompt(value) {
      let settled = false;
      const turn = /** @type {Promise<any>} */ (bridge.onRequest("session/prompt", { sessionId, prompt: text(value) })).finally(() => (settled = true));
      turn.catch(() => {});
      for (let i = 0; i < 2_000 && !settled; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.runAll();
      }
      assert.ok(settled, "the turn never settled: the thread stays in Working");
      return turn;
    },
  };
}

test("an answer Backstage stored before its 502 is not sent to the next run's question with the same id", async (t) => {
  const world = await start(t, {
    questions: ["Delete README.md?", "Delete LICENSE?"],
    answers: ["yes", "no"],
    afterReply: (attempt) => {
      if (attempt === 1) throw badGateway();
    },
  });
  assert.deepEqual(await world.prompt("Ask twice"), { stopReason: "end_turn" });
  assert.deepEqual(world.asked, ["Delete README.md?", "Delete LICENSE?"]);
  assert.deepEqual(world.stored, ["Delete README.md? yes", "Delete LICENSE? no"]);
});

test("Stop while an answer waits for Backstage ends the turn and does not send the answer", async (t) => {
  const world = await start(t, {
    questions: ["Delete README.md?"],
    answers: ["yes"],
    onReply: () => {
      // Halfway through the pause before the next attempt.
      setTimeout(() => world.bridge.onNotification("session/cancel", { sessionId: world.sessionId }), 500);
      throw badGateway();
    },
  });
  assert.deepEqual(await world.prompt("Ask, then Stop"), { stopReason: "cancelled" });
  assert.equal(world.attempts(), 1);
  assert.deepEqual(world.stored, []);
});

test("a Backstage that stays down fails the turn, and the answer can then be sent as a message", async (t) => {
  let down = true;
  const world = await start(t, {
    questions: ["Delete README.md?"],
    answers: ["yes"],
    onReply: () => {
      if (down) throw badGateway();
    },
  });
  await assert.rejects(world.prompt("Ask"), /returned 502/);
  down = false;
  assert.deepEqual(await world.prompt("yes, delete it"), { stopReason: "end_turn" });
  assert.deepEqual(world.stored, ["Delete README.md? yes, delete it"]);
});

test("an answer sent as a message survives a 502", async (t) => {
  const world = await start(t, {
    questions: ["Delete README.md?"],
    answers: [null],
    onReply: (attempt) => {
      if (attempt <= 3) throw badGateway();
    },
  });
  await world.prompt("Ask");
  assert.deepEqual(world.stored, [], "the question was dismissed");
  assert.deepEqual(await world.prompt("no"), { stopReason: "end_turn" });
  assert.deepEqual(world.stored, ["Delete README.md? no"]);
});
