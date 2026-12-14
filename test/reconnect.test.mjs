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

/** @param {string} stateDir */
const configFor = (stateDir) => ({
  backstageUrl: "",
  token: "",
  stateDir,
  repo: "alaborderie/cloud-agent-runner-sandbox",
  base: "main",
  defaultModel: "sol",
  models: [{ id: "sol", name: "Sol", tier: "sol" }],
});

/** @param {string} stateDir @param {any} client @param {{ updates?: any[], elicitations?: any[] }} [acp] */
function scriptedBridge(stateDir, client, acp = {}) {
  const updates = acp.updates ?? [];
  const elicitations = acp.elicitations ?? [];
  const bridge = createBridge({
    config: configFor(stateDir),
    client,
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ method, /** @type {any} */ params) => method === "session/update" && updates.push(params.update),
        request: (/** @type {string} */ method, /** @type {any} */ params) => {
          if (method !== "elicitation/create") throw new Error(`unexpected ACP request ${method}`);
          elicitations.push(params);
          return Promise.resolve({ action: "accept", content: { "ask-1": "no" } });
        },
      }),
  });
  return { bridge, updates, elicitations };
}

test("a 502 on reply is retried with the same answer and the turn carries on", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const question = { questionId: "ask-1", runId: "run-1", question: "Should I delete README.md?", options: ["yes", "no"] };
  const agent = { id: "ag_reply", status: "needs_input", openQuestions: [question] };
  /** @type {{ questionId: string, answer: string }[]} */
  const replies = [];
  let failures = 0;
  const client = {
    createAgent: async () => agent,
    getAgent: async () => agent,
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replies.push({ questionId, answer });
      if (++failures <= 2) throw new BackstageError("POST", `/agents/${id}/reply`, 502, "bad gateway");
      agent.status = "running";
      agent.openQuestions = [];
      return null;
    },
    events: async function* () {
      yield { seq: 1, runId: "run-2", event: { type: "assistant.message", text: "Carried on.", parent_call_id: null } };
      agent.status = "succeeded";
      yield { seq: 2, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  const { bridge, updates, elicitations } = scriptedBridge(stateDir, /** @type {any} */ (client));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the question is asked once, not lost when the reply fails");
  assert.deepEqual(
    replies,
    [
      { questionId: "ask-1", answer: "no" },
      { questionId: "ask-1", answer: "no" },
      { questionId: "ask-1", answer: "no" },
    ],
    "every retry posts the accepted answer",
  );
  assert.match(updates.map((u) => u.content?.text ?? "").join(""), /Carried on\.[\s\S]*Cloud agent ag_reply succeeded\./);
});

test("a 502 while loading a question retries it instead of losing the question", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const question = { questionId: "ask-1", runId: "run-1", question: "Should I delete README.md?", options: ["yes", "no"] };
  const agent = { id: "ag_question", status: "running", openQuestions: /** @type {any[]} */ ([]) };
  let reads = 0;
  /** @type {{ questionId: string, answer: string }[]} */
  const replies = [];
  const client = {
    createAgent: async () => agent,
    getAgent: async () => {
      if (++reads === 1) throw new BackstageError("GET", "/agents/ag_question", 502, "bad gateway");
      return agent;
    },
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replies.push({ questionId, answer });
      agent.status = "running";
      agent.openQuestions = [];
      return null;
    },
    events: async function* () {
      agent.status = "needs_input";
      agent.openQuestions = [question];
      yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
      yield { seq: 2, runId: "run-2", event: { type: "assistant.message", text: "Answered after outage.", parent_call_id: null } };
      agent.status = "succeeded";
      yield { seq: 3, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  const { bridge, updates, elicitations } = scriptedBridge(stateDir, /** @type {any} */ (client));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.ok(reads >= 2, "the question lookup is retried");
  assert.equal(elicitations.length, 1, "the question still reaches T3 after the outage");
  assert.deepEqual(replies, [{ questionId: "ask-1", answer: "no" }]);
  assert.match(updates.map((u) => u.content?.text ?? "").join(""), /Answered after outage\.[\s\S]*Cloud agent ag_question succeeded\./);
});

test("a reply whose first response was lost is accepted when its retry gets 409", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const agent = {
    id: "ag_lost",
    status: "needs_input",
    openQuestions: [{ questionId: "ask-1", runId: "run-1", question: "Continue?", options: ["yes", "no"] }],
  };
  let attempts = 0;
  const client = {
    createAgent: async () => agent,
    getAgent: async () => agent,
    reply: async () => {
      attempts++;
      if (attempts === 1) {
        agent.status = "running";
        throw new BackstageError("POST", "/agents/ag_lost/reply", 502, "response lost after accept");
      }
      throw new BackstageError("POST", "/agents/ag_lost/reply", 409, '{"error":"no_such_open_question"}');
    },
    events: async function* () {
      yield { seq: 1, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
      agent.status = "succeeded";
    },
  };
  const { bridge } = scriptedBridge(stateDir, /** @type {any} */ (client));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Answer" }] });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(attempts, 2, "the retry checks the agent instead of failing on the stale question conflict");
});

test("an answer saved before a bridge restart is posted without asking again", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const first = createBridge({
    config: configFor(stateDir),
    client: /** @type {any} */ ({}),
    acp: () => /** @type {any} */ ({ notify: () => {} }),
  });
  const { sessionId } = /** @type {any} */ (await first.onRequest("session/new", { cwd: stateDir }));
  const file = path.join(stateDir, "sessions", `${encodeURIComponent(sessionId)}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  record.agentId = "ag_saved";
  record.pendingReplies = [{ agentId: "ag_saved", questionId: "ask-1", answer: "no" }];
  fs.writeFileSync(file, JSON.stringify(record));

  const agent = {
    id: "ag_saved",
    status: "needs_input",
    openQuestions: [{ questionId: "ask-1", runId: "run-1", question: "Continue?", options: ["yes", "no"] }],
  };
  /** @type {{ questionId: string, answer: string }[]} */
  const replies = [];
  const client = {
    getAgent: async () => agent,
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replies.push({ questionId, answer });
      agent.status = "running";
      agent.openQuestions = [];
      return null;
    },
    events: async function* () {
      yield { seq: 1, runId: "run-2", event: { type: "assistant.message", text: "Resumed.", parent_call_id: null } };
      agent.status = "succeeded";
      yield { seq: 2, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
    },
  };
  /** @type {any[]} */
  const elicitations = [];
  const second = scriptedBridge(stateDir, /** @type {any} */ (client), { elicitations });
  await second.bridge.onRequest("session/load", { sessionId, cwd: stateDir });
  const result = await second.bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Continue where you left off. Your last turn was cut short." }],
  });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 0, "the saved answer is used without asking the user again");
  assert.deepEqual(replies, [{ questionId: "ask-1", answer: "no" }]);
});
