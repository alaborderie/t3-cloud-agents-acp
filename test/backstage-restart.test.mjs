// @ts-check
// The bridge through a Backstage restart: retries on reply and status reads, saved answers
// across a bridge restart, and Stop while a reply is waiting to be retried.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

const AGENT_ID = "ag_restart";
const QUESTION = { questionId: "ask-1", runId: "run-1", question: "Should I delete README.md?", options: ["yes", "no"] };
const RESUME = "Continue where you left off. Your last turn was cut short.";

/** @param {any} state */
function agentOf(state) {
  return {
    id: AGENT_ID,
    status: state.status,
    branch: "cloud-agent/restart",
    ...(state.status === "needs_input" ? { openQuestions: [{ ...QUESTION, runId: state.runId }] } : {}),
  };
}

/** @param {{ startStatus?: string, runId?: string, getFailures?: number, replyFailures?: number, replyNever?: boolean, replyConflict?: boolean }} [options] */
function clientOf(options = {}) {
  /** @type {{ status: string, runId: string, gets: number, replies: [string, string, string][], stopped: boolean }} */
  const state = {
    status: options.startStatus ?? "running",
    runId: options.runId ?? "run-1",
    gets: 0,
    replies: [],
    stopped: false,
  };
  let replyCalls = 0;
  const client = {
    createAgent: async () => agentOf(state),
    getAgent: async () => {
      state.gets++;
      if (state.gets <= (options.getFailures ?? 0)) throw new BackstageError("GET", `/agents/${AGENT_ID}`, 502, "restarting");
      return agentOf(state);
    },
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      state.replies.push([id, questionId, answer]);
      replyCalls++;
      if (options.replyNever) return new Promise(() => {});
      if (replyCalls <= (options.replyFailures ?? 0)) throw new BackstageError("POST", `/agents/${AGENT_ID}/reply`, 502, "restarting");
      if (options.replyConflict && replyCalls === (options.replyFailures ?? 0) + 1) {
        state.status = "succeeded";
        throw new BackstageError("POST", `/agents/${AGENT_ID}/reply`, 409, "no_such_open_question");
      }
      state.status = "succeeded";
      return null;
    },
    message: async () => null,
    stop: async () => {
      state.stopped = true;
      return null;
    },
    /** @param {string} _id @param {number} after */
    async *events(_id, after) {
      if (after < 1) yield { seq: 1, runId: "run-1", event: { type: "agent.run_started", runId: "run-1", reason: "initial" } };
      if (after < 2) yield { seq: 2, runId: "run-1", event: { type: "assistant.message", text: "Waiting for an answer.", parent_call_id: null } };
      if (after < 3) {
        state.status = "needs_input";
        yield { seq: 3, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
      }
      if (after >= 3 && state.status === "succeeded") {
        if (after < 4) yield { seq: 4, runId: "run-2", event: { type: "agent.run_started", runId: "run-2", reason: "reply" } };
        if (after < 5) yield { seq: 5, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
      }
    },
  };
  return { client, state };
}

/** @param {string} stateDir @param {ReturnType<typeof clientOf>["client"]} client @param {string | string[]} [answers] */
function bridgeOf(stateDir, client, answers = "no") {
  const values = Array.isArray(answers) ? answers : [answers];
  let answered = 0;
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const elicitations = [];
  const acp = {
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method @param {any} params */
    request(method, params) {
      if (method !== "elicitation/create") throw new Error(`unexpected ACP request ${method}`);
      elicitations.push(params);
      return Promise.resolve({ action: "accept", content: { [QUESTION.questionId]: values[Math.min(answered++, values.length - 1)] } });
    },
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "alaborderie/cloud-agent-runner-sandbox", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ (client),
    acp: () => /** @type {any} */ (acp),
  });
  return { bridge, updates, elicitations };
}

/** @param {string} name */
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `acp-${name}-`));

/**
 * Runs a turn while advancing mocked timers until it settles.
 * @template T
 * @param {Promise<T>} promise
 * @param {{ tick: (ms: number) => void }} timers
 * @returns {Promise<T>}
 */
async function settle(promise, timers) {
  /** @type {{ done: boolean, value?: T, error?: unknown }} */
  const box = { done: false };
  promise.then(
    (value) => ((box.done = true), (box.value = value)),
    (error) => ((box.done = true), (box.error = error)),
  );
  for (let i = 0; i < 100 && !box.done; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!box.done) timers.tick(1_000);
  }
  if (!box.done) throw new Error("the turn did not settle");
  if (box.error) throw box.error;
  return /** @type {T} */ (box.value);
}

/** @param {import("node:test").TestContext} t @param {string} stateDir */
function cleanup(t, stateDir) {
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
}

test("a 502 on the status read and on /reply is retried until Backstage is back, and the question is asked once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-retry");
  cleanup(t, dir);
  const { client, state } = clientOf({ getFailures: 1, replyFailures: 2 });
  const { bridge, elicitations, updates } = bridgeOf(dir, client);
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const result = await settle(bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }), t.mock.timers);
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the answered question is not shown again");
  assert.ok(state.gets >= 2, "the failed status read was retried");
  assert.deepEqual(state.replies, [[AGENT_ID, "ask-1", "no"], [AGENT_ID, "ask-1", "no"], [AGENT_ID, "ask-1", "no"]], "each 502 retried the same answer");
  assert.match(
    updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""),
    /Cloud agent ag_restart succeeded\./,
  );
  const [stateFile] = fs.readdirSync(path.join(dir, "sessions"));
  assert.equal(fs.statSync(path.join(dir, "sessions", /** @type {string} */ (stateFile))).mode & 0o777, 0o600, "state files with answers are private");
});

test("an answer saved before a bridge restart is posted on resume without asking T3 again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-resume");
  cleanup(t, dir);
  const first = clientOf({ replyNever: true });
  const firstBridge = bridgeOf(dir, first.client);
  const { sessionId } = /** @type {any} */ (await firstBridge.bridge.onRequest("session/new", { cwd: dir }));
  void firstBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  for (let i = 0; i < 100 && first.state.replies.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.state.replies.length, 1, "the first bridge reached POST /reply");

  const second = clientOf({ startStatus: "needs_input" });
  const secondBridge = bridgeOf(dir, second.client);
  await secondBridge.bridge.onRequest("session/load", { sessionId, cwd: dir });
  const result = await settle(
    secondBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: RESUME }] }),
    t.mock.timers,
  );
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(secondBridge.elicitations.length, 0, "resume did not ask the answered question again");
  assert.deepEqual(second.state.replies, [[AGENT_ID, "ask-1", "no"]], "the saved answer reached Backstage");
});

test("a reply that conflicts after a retry because the answer already took effect counts as delivered", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-conflict");
  cleanup(t, dir);
  const { client } = clientOf({ replyFailures: 1, replyConflict: true });
  const { bridge, elicitations } = bridgeOf(dir, client);
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const result = await settle(bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }), t.mock.timers);
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1);
});

test("a saved answer is not sent to a later run that reuses the same question id", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-reuse");
  cleanup(t, dir);
  const first = clientOf({ replyNever: true });
  const firstBridge = bridgeOf(dir, first.client, "no");
  const { sessionId } = /** @type {any} */ (await firstBridge.bridge.onRequest("session/new", { cwd: dir }));
  void firstBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  for (let i = 0; i < 100 && first.state.replies.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.state.replies.length, 1);

  const second = clientOf({ startStatus: "needs_input", runId: "run-2" });
  const secondBridge = bridgeOf(dir, second.client, "yes");
  await secondBridge.bridge.onRequest("session/load", { sessionId, cwd: dir });
  const result = await settle(
    secondBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: RESUME }] }),
    t.mock.timers,
  );
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(secondBridge.elicitations.length, 1, "the new run's question is asked again");
  assert.deepEqual(second.state.replies, [[AGENT_ID, "ask-1", "yes"]], "only the new run's answer is posted");
});

test("an ordinary prompt sends a saved answer first and uses the prompt text only for remaining questions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-prompt");
  cleanup(t, dir);
  const first = clientOf({ replyNever: true });
  const firstBridge = bridgeOf(dir, first.client, "no");
  const { sessionId } = /** @type {any} */ (await firstBridge.bridge.onRequest("session/new", { cwd: dir }));
  void firstBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  for (let i = 0; i < 100 && first.state.replies.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));

  const second = clientOf({ startStatus: "needs_input" });
  const secondBridge = bridgeOf(dir, second.client, "yes");
  await secondBridge.bridge.onRequest("session/load", { sessionId, cwd: dir });
  const result = await settle(
    secondBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "A follow-up" }] }),
    t.mock.timers,
  );
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(secondBridge.elicitations.length, 0);
  assert.deepEqual(second.state.replies, [[AGENT_ID, "ask-1", "no"]], "the saved answer is not overwritten by the prompt");
});

test("after a saved answer starts a new run, prompt text does not answer its new question", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-prompt-next");
  cleanup(t, dir);
  const first = clientOf({ replyNever: true });
  const firstBridge = bridgeOf(dir, first.client, "no");
  const { sessionId } = /** @type {any} */ (await firstBridge.bridge.onRequest("session/new", { cwd: dir }));
  void firstBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  for (let i = 0; i < 100 && first.state.replies.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));

  const second = clientOf({ startStatus: "needs_input" });
  let replies = 0;
  second.client.reply = async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
    second.state.replies.push([id, questionId, answer]);
    replies++;
    if (replies === 1) {
      second.state.status = "needs_input";
      second.state.runId = "run-2";
    } else {
      second.state.status = "succeeded";
    }
    return null;
  };
  const secondBridge = bridgeOf(dir, second.client, "yes");
  await secondBridge.bridge.onRequest("session/load", { sessionId, cwd: dir });
  const result = await settle(
    secondBridge.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "A follow-up" }] }),
    t.mock.timers,
  );
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(secondBridge.elicitations.length, 1, "the new run's question is shown");
  assert.deepEqual(second.state.replies, [[AGENT_ID, "ask-1", "no"], [AGENT_ID, "ask-1", "yes"]]);
});

test("a needs_input status is recovered after a stream error even when the reopened stream stays idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-idle");
  cleanup(t, dir);
  const { client, state } = clientOf({ startStatus: "needs_input" });
  client.createAgent = async () => ({ id: AGENT_ID, status: "running", branch: "cloud-agent/restart" });
  let connections = 0;
  client.events = async function* (_id, after) {
    const connection = ++connections;
    if (connection === 1) {
      yield { seq: 1, runId: "run-1", event: { type: "assistant.message", text: "Before the drop", parent_call_id: null } };
      throw new BackstageError("GET", `/agents/${AGENT_ID}/events`, 503, "restarting");
    }
    if (state.status !== "succeeded") await new Promise(() => {});
    if (after < 2) yield { seq: 2, runId: "run-2", event: { type: "agent.run_started", runId: "run-2", reason: "reply" } };
    if (after < 3) yield { seq: 3, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
  };
  const { bridge, elicitations } = bridgeOf(dir, client);
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const result = await settle(bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }), t.mock.timers);
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the question is still shown after the failed stream");
  assert.deepEqual(state.replies, [[AGENT_ID, "ask-1", "no"]]);
});

test("a new needs_input in a later run is shown even while a reply is still awaiting its run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-next-question");
  cleanup(t, dir);
  const { client, state } = clientOf();
  let answers = 0;
  client.reply = async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
    state.replies.push([id, questionId, answer]);
    answers++;
    if (answers === 1) {
      state.status = "needs_input";
      state.runId = "run-2";
    } else {
      state.status = "succeeded";
    }
    return null;
  };
  let connections = 0;
  client.events = async function* (_id, after) {
    if (++connections === 1) {
      state.status = "needs_input";
      state.runId = "run-1";
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
      return;
    }
    if (state.status !== "succeeded") await new Promise(() => {});
    if (after < 2) yield { seq: 2, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
  };
  const { bridge, elicitations } = bridgeOf(dir, client, ["no", "yes"]);
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const result = await settle(bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask twice" }] }), t.mock.timers);
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 2, "the new run's question is shown");
  assert.deepEqual(state.replies, [[AGENT_ID, "ask-1", "no"], [AGENT_ID, "ask-1", "yes"]]);
});

test("Stop while /reply is waiting to retry ends cancelled and posts nothing more", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("reply-stop");
  cleanup(t, dir);
  const { client, state } = clientOf({ replyFailures: 100 });
  const { bridge } = bridgeOf(dir, client);
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  for (let i = 0; i < 100 && state.replies.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.replies.length, 1, "the first reply attempt happened");
  bridge.onNotification("session/cancel", { sessionId });
  const result = await settle(turn, t.mock.timers);
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(state.replies.length, 1, "no answer was retried after Stop");
  assert.equal(state.stopped, true);
});
