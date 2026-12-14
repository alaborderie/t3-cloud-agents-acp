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
 * @param {import("node:test").TestContext} t
 * @param {(agent: any, call: number) => Promise<void>} onReply
 */
function replyTest(t, onReply) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-reply-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  /** @type {any} */
  const agent = {
    id: "ag_reply",
    status: "running",
    released: false,
    openQuestions: [{ questionId: "ask-1", runId: "run-1", question: "Proceed?", options: ["yes", "no"] }],
  };
  /** @type {string[][]} */
  const replies = [];
  /** @type {any[]} */
  const updates = [];
  let elicitations = 0;
  let events = 0;
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "alaborderie/cloud-agent-runner-sandbox", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ ({
      createAgent: async () => agent,
      getAgent: async () => agent,
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        replies.push([id, questionId, answer]);
        await onReply(agent, replies.length);
      },
      async *events() {
        events++;
        agent.status = "needs_input";
        yield { seq: 1, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
        // Backstage keeps the run waiting until the reply is accepted.
        while (!agent.released) await new Promise(() => {});
        agent.status = "succeeded";
        yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
      },
    }),
    acp: () => /** @type {any} */ ({
      notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update),
      request: async () => {
        elicitations++;
        return { action: "accept", content: { "ask-1": "no" } };
      },
    }),
  });
  return { bridge, stateDir, replies, updates, counts: () => ({ elicitations, events }) };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {any} bridge
 * @param {string} cwd
 */
async function runReplyTurn(t, bridge, cwd) {
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd }));
  let settled = false;
  const turn = /** @type {Promise<any>} */ (
    Promise.resolve(bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] })).finally(() => {
      settled = true;
    })
  );
  for (let i = 0; i < 40 && !settled; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  return turn;
}

test("a 502 on /reply is retried until Backstage is back with the same answer and the question is not asked again", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, stateDir, replies, updates, counts } = replyTest(t, async (agent, call) => {
    if (call <= 31) throw new BackstageError("POST", "/agents/ag_reply/reply", 502, "bad gateway");
    agent.status = "running";
    agent.released = true;
    agent.openQuestions = [];
  });
  assert.deepEqual(await runReplyTurn(t, bridge, stateDir), { stopReason: "end_turn" });
  assert.equal(counts().elicitations, 1, "the answer is not asked again");
  assert.equal(replies.length, 32);
  assert.ok(replies.every((reply) => reply.join("\0") === "ag_reply\0ask-1\0no"));
  assert.match(updates.map((u) => u.content?.text ?? "").join(""), /ag_reply succeeded/);
});

test("a reply whose response was lost succeeds when Backstage says the question is already answered", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, stateDir, replies, updates, counts } = replyTest(t, async (agent) => {
    agent.status = "running";
    agent.released = true;
    agent.openQuestions = [];
    throw new BackstageError("POST", "/agents/ag_reply/reply", 409, "no_such_open_question");
  });
  assert.deepEqual(await runReplyTurn(t, bridge, stateDir), { stopReason: "end_turn" });
  assert.equal(counts().elicitations, 1);
  assert.equal(replies.length, 1);
  assert.match(updates.map((u) => u.content?.text ?? "").join(""), /ag_reply succeeded/);
});

test("a retried reply does not answer a new run's question with the same id", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, stateDir, replies, updates } = replyTest(t, async (agent, call) => {
    if (call > 1) throw new Error("old answer was sent to the new run's question");
    agent.released = true;
    agent.openQuestions = [{ questionId: "ask-1", runId: "run-2", question: "Proceed again?", options: ["yes", "no"] }];
    throw new BackstageError("POST", "/agents/ag_reply/reply", 502, "bad gateway");
  });
  assert.deepEqual(await runReplyTurn(t, bridge, stateDir), { stopReason: "end_turn" });
  assert.equal(replies.length, 1);
  assert.match(updates.map((u) => u.content?.text ?? "").join(""), /ag_reply succeeded/);
});
