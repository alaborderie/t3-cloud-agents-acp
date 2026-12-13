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
 * A bridge whose loaded session follows an agent that waits for two answers. Backstage answers
 * 502 to the first read (as T3 and Backstage can restart together) and to the second reply.
 * @param {import("node:test").TestContext} t @param {string} text the prompt
 */
async function promptDuringOutage(t, text) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const badGateway = () => new BackstageError("CALL", "/agents/ag_outage", 502, "Bad Gateway");
  let open = ["ask-1", "ask-2"].map((questionId) => ({ questionId, runId: "run-1", question: `${questionId}?`, options: [] }));
  let reads = 0;
  let forms = 0;
  /** @type {string[][]} */
  const replies = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ ({
      getAgent: async () => {
        if (++reads === 1) throw badGateway();
        return { id: "ag_outage", status: open.length > 0 ? "needs_input" : "succeeded", openQuestions: open };
      },
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        replies.push([questionId, answer]);
        if (replies.length === 2) throw badGateway();
        open = open.filter((q) => q.questionId !== questionId);
      },
      async *events() {
        yield { seq: 9, runId: "run-2", event: { type: "agent.status", status: "succeeded" } };
      },
    }),
    acp: () =>
      /** @type {any} */ ({
        notify: () => {},
        request: async () => (forms++, { action: "accept", content: { "ask-1": "form 1", "ask-2": "form 2" } }),
      }),
  });
  const record = { cwd: stateDir, modelId: "sol", agentId: "ag_outage", stream: { lastSeq: 8, lastRun: null, statusError: null, costUsd: 0 }, linkedPrUrl: null };
  fs.mkdirSync(path.join(stateDir, "sessions"));
  fs.writeFileSync(path.join(stateDir, "sessions", "cas-outage.json"), JSON.stringify(record));
  await bridge.onRequest("session/load", { sessionId: "cas-outage", cwd: stateDir });
  /** @type {unknown} */
  let result;
  const turn = bridge.onRequest("session/prompt", { sessionId: "cas-outage", prompt: [{ type: "text", text }] }).then(
    (value) => (result = value),
    (error) => (result = error),
  );
  for (let i = 0; i < 100 && result === undefined; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.runAll();
  }
  assert.notEqual(result, undefined, "the turn never settled");
  await turn;
  return { result, forms, replies };
}

test("a T3 restart during a Backstage outage still asks the open questions, and posts each missing answer once", async (t) => {
  assert.deepEqual(await promptDuringOutage(t, "Continue where you left off. Your last turn was cut short."), {
    result: { stopReason: "end_turn" },
    forms: 1,
    replies: [["ask-1", "form 1"], ["ask-2", "form 2"], ["ask-2", "form 2"]],
  });
});

test("an answer sent as a thread message survives a Backstage outage without a form", async (t) => {
  assert.deepEqual(await promptDuringOutage(t, "Use main"), {
    result: { stopReason: "end_turn" },
    forms: 0,
    replies: [["ask-1", "Use main"], ["ask-2", "Use main"], ["ask-2", "Use main"]],
  });
});
