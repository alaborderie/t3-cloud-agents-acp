// @ts-check
// A Backstage deploy returns 502s or refuses connections for a few seconds. A question, its
// answer, and a saved answer across a restart must survive and the turn must finish.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

const AGENT = "ag_1";
const QUESTION = [{ questionId: "ask-1", runId: "run-1", question: "Should I delete README.md?", options: ["yes", "no"] }];

/** @param {string} stateDir */
const configFor = (stateDir) => ({
  backstageUrl: "",
  token: "",
  stateDir,
  repo: "o/r",
  base: "main",
  defaultModel: "sol",
  models: [{ id: "sol", name: "Sol", tier: "sol" }],
});

/** @param {string} prefix */
const tempState = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `acp-${prefix}-`));

/**
 * A bridge whose scripted agent asks one question on its first run and finishes after the reply.
 * @param {{ stateDir: string, client: any, onElicit?: (params: any) => any }} options
 */
function scriptedBridge(options) {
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
      return Promise.resolve(options.onElicit?.(params));
    },
  };
  const bridge = createBridge({ config: /** @type {any} */ (configFor(options.stateDir)), client: options.client, acp: () => /** @type {any} */ (acp) });
  return { bridge, updates, elicitations };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");

test("a 502 from POST /reply is retried with the same answer and the turn finishes", async (t) => {
  const stateDir = tempState("reply-outage");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let replied = false;
  let replyAttempts = 0;
  const agent = () => ({
    id: AGENT,
    status: replied ? "succeeded" : "needs_input",
    branch: "cloud-agent/1",
    openQuestions: replied ? [] : QUESTION,
  });
  const client = {
    createAgent: async () => ({ id: AGENT, status: "queued", branch: "cloud-agent/1" }),
    getAgent: async () => agent(),
    reply: async () => {
      replyAttempts++;
      if (replyAttempts === 1) throw new BackstageError("POST", `/agents/${AGENT}/reply`, 502, "bad gateway");
      replied = true;
      return null;
    },
    async *events() {
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
      yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  const { bridge, updates, elicitations } = scriptedBridge({
    stateDir,
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the question is asked once");
  assert.equal(replyAttempts, 2, "the reply is retried after the 502");
  assert.match(messageText(updates), /Cloud agent ag_1 succeeded\./);
});

test("a failed question lookup after needs_input is retried instead of losing the question", async (t) => {
  const stateDir = tempState("question-outage");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let replied = false;
  let reads = 0;
  const agent = () => ({
    id: AGENT,
    status: replied ? "succeeded" : "needs_input",
    branch: "cloud-agent/1",
    openQuestions: replied ? [] : QUESTION,
  });
  const client = {
    createAgent: async () => ({ id: AGENT, status: "queued", branch: "cloud-agent/1" }),
    getAgent: async () => {
      if (++reads === 1) throw new TypeError("fetch failed during Backstage restart");
      return agent();
    },
    reply: async () => {
      replied = true;
      return null;
    },
    async *events() {
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
      yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  const { bridge, updates, elicitations } = scriptedBridge({
    stateDir,
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.ok(reads >= 2, "the question lookup was retried");
  assert.equal(elicitations.length, 1, "the question still reaches T3");
  assert.match(messageText(updates), /Cloud agent ag_1 succeeded\./);
});

test("an answer saved before a reply outage is posted after session/load without asking again", async (t) => {
  const stateDir = tempState("saved-answer");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let replied = false;
  const agent = () => ({
    id: AGENT,
    status: replied ? "succeeded" : "needs_input",
    branch: "cloud-agent/1",
    openQuestions: replied ? [] : QUESTION,
  });
  const firstClient = {
    createAgent: async () => ({ id: AGENT, status: "queued", branch: "cloud-agent/1" }),
    getAgent: async () => agent(),
    reply: () => new Promise(() => {}),
    async *events() {
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
    },
  };
  const first = scriptedBridge({
    stateDir,
    client: firstClient,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  const { sessionId } = /** @type {any} */ (await first.bridge.onRequest("session/new", { cwd: stateDir }));
  const firstTurn = /** @type {Promise<any>} */ (first.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, "sessions", `${encodeURIComponent(sessionId)}.json`), "utf8"));
  assert.deepEqual(saved.pendingReplies, { "ask-1": "no" }, "the answer is on disk before Backstage accepts it");
  await first.bridge.onRequest("session/close", { sessionId });
  await firstTurn;

  /** @type {[string, string][]} */
  const sent = [];
  const secondClient = {
    getAgent: async () => agent(),
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      sent.push([questionId, answer]);
      replied = true;
      return null;
    },
    async *events() {
      yield { seq: 2, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  const second = scriptedBridge({
    stateDir,
    client: secondClient,
    onElicit: () => assert.fail("the saved answer must not be asked again"),
  });
  await second.bridge.onRequest("session/load", { sessionId, cwd: stateDir });
  const result = await second.bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Continue where you left off. Your last turn was cut short." }],
  });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(second.elicitations.length, 0);
  assert.deepEqual(sent, [["ask-1", "no"]]);
  assert.match(messageText(second.updates), /Cloud agent ag_1 succeeded\./);
});

test("a 4xx reply is not retried", async (t) => {
  const stateDir = tempState("reply-4xx");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let replyAttempts = 0;
  const client = {
    createAgent: async () => ({ id: AGENT, status: "queued", branch: "cloud-agent/1" }),
    getAgent: async () => ({ id: AGENT, status: "needs_input", branch: "cloud-agent/1", openQuestions: QUESTION }),
    reply: async () => {
      replyAttempts++;
      throw new BackstageError("POST", `/agents/${AGENT}/reply`, 404, "not found");
    },
    async *events() {
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
    },
  };
  const { bridge } = scriptedBridge({ stateDir, client, onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }) });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  await assert.rejects(
    bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }),
    /returned 404/,
  );
  assert.equal(replyAttempts, 1);
});
