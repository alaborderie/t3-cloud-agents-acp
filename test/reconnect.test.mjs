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
 * A bridge on a Backstage whose agent asks `ask-1` in each of its `runs`, then succeeds. Calls
 * fail with a 502 while `state.down` is above 0; `state.loseResponse` lets the next answer land
 * but answers it with a 502. `answers` are what T3 returns for each question it shows, in order.
 * @param {import("node:test").TestContext} t @param {{ runs: string[], answers: any[] }} options
 */
async function askingAgent(t, { runs, answers }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-outage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const state = { down: 0, loseResponse: false };
  /** @type {any[]} */
  const log = [];
  /** @type {string[][]} what Backstage accepted, as [run id, answer] */
  const accepted = [];
  let run = 0;
  const publish = (/** @type {any} */ event) => log.push({ seq: log.length + 1, runId: `run-${run}`, event });
  const startRun = () => {
    run++;
    publish({ type: "agent.run_started", runId: `run-${run}`, reason: run === 1 ? "initial" : "reply" });
    publish({ type: "agent.status", status: run <= runs.length ? "needs_input" : "succeeded" });
  };
  const view = () =>
    run <= runs.length
      ? { id: "ag_1", status: "needs_input", openQuestions: [{ questionId: "ask-1", runId: `run-${run}`, question: runs[run - 1] }] }
      : { id: "ag_1", status: "succeeded", openQuestions: [] };
  const badGateway = () => new BackstageError("CALL", "/agents/ag_1", 502, "Bad Gateway");
  const reach = () => {
    if (state.down > 0) throw (state.down--, badGateway());
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
    client: /** @type {any} */ ({
      createAgent: async () => (startRun(), view()),
      getAgent: async () => (reach(), view()),
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        reach();
        accepted.push([`run-${run}`, answer]);
        startRun();
        if (state.loseResponse) throw ((state.loseResponse = false), badGateway());
      },
      async *events(/** @type {string} */ id, /** @type {number} */ after) {
        reach();
        yield* log.filter((e) => e.seq > after);
      },
    }),
    acp: () => /** @type {any} */ ({ notify: () => {}, request: async () => answers.shift() }),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const prompt = (/** @type {string} */ text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  return { state, accepted, prompt };
}

test("an answer whose response was lost is not posted again to the next run's question with the same id", async (t) => {
  const answer = (/** @type {string} */ text) => ({ action: "accept", content: { "ask-1": text } });
  const agent = await askingAgent(t, { runs: ["Delete README.md?", "Delete the branch?"], answers: [answer("yes"), answer("no")] });
  agent.state.loseResponse = true;
  assert.deepEqual(await agent.prompt("Ask twice"), { stopReason: "end_turn" });
  assert.deepEqual(agent.accepted, [["run-1", "yes"], ["run-2", "no"]]);
});

test("a message that answers a dismissed question survives an outage", async (t) => {
  for (const down of [1, 2]) {
    const agent = await askingAgent(t, { runs: ["Delete README.md?"], answers: [{ action: "cancel" }] });
    await agent.prompt("Ask first");
    agent.state.down = down;
    assert.deepEqual(await agent.prompt("Keep it"), { stopReason: "end_turn" });
    assert.deepEqual(agent.accepted, [["run-1", "Keep it"]]);
  }
});

test("an answer by message whose response was lost is posted once", async (t) => {
  const agent = await askingAgent(t, { runs: ["Delete README.md?"], answers: [{ action: "cancel" }] });
  await agent.prompt("Ask first");
  agent.state.loseResponse = true;
  assert.deepEqual(await agent.prompt("Keep it"), { stopReason: "end_turn" });
  assert.deepEqual(agent.accepted, [["run-1", "Keep it"]]);
});
