// @ts-check
// Config and brief budgets, cumulative cost across follow-up messages, and the budget-stop message.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig } from "../src/config.mjs";

/** @param {string} dir @param {number | null} maxCostUsd @param {any} client @param {any[]} updates @param {string[]} [requests] */
function makeBridge(dir, maxCostUsd, client, updates, requests = []) {
  return createBridge({
    config: {
      backstageUrl: "",
      token: "",
      stateDir: dir,
      repo: "alaborderie/cloud-agent-runner-sandbox",
      base: "main",
      maxCostUsd,
      defaultModel: "sol",
      models: [{ id: "sol", name: "Sol", tier: "sol" }],
    },
    client: /** @type {any} */ (client),
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ _method, /** @type {any} */ params) => updates.push(params.update),
        request: (/** @type {string} */ method) => (requests.push(method), Promise.resolve({ action: "cancel" })),
      }),
  });
}

/** @param {any} bridge @param {string} dir @returns {Promise<string>} */
const open = async (bridge, dir) => /** @type {string} */ ((await bridge.onRequest("session/new", { cwd: dir })).sessionId);

/** @param {any[]} updates */
const finalText = (updates) => updates.at(-1)?.content?.text ?? "";

test("config maxCostUsd loads and defaults to no budget", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const base = { backstageUrl: "http://127.0.0.1:1", token: "cat_test" };
  fs.writeFileSync(file, JSON.stringify({ ...base, maxCostUsd: 2.5 }));
  assert.equal(loadConfig(["--config", file], {}).maxCostUsd, 2.5);
  fs.writeFileSync(file, JSON.stringify(base));
  assert.equal(loadConfig(["--config", file], {}).maxCostUsd, null);
});

test("a brief budget wins over config, stops the agent, and the final message gives both amounts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-brief-"));
  const requests = /** @type {any[]} */ ([]);
  const updates = /** @type {any[]} */ ([]);
  let status = "running";
  let unblock = () => {};
  const stopped = new Promise((resolve) => (unblock = () => resolve(undefined)));
  const client = {
    /** @param {any} request */
    createAgent(request) {
      requests.push(request);
      return Promise.resolve({ id: "ag_budget", status: "queued" });
    },
    getAgent: () => Promise.resolve({ id: "ag_budget", status }),
    stop(/** @type {string} */ id) {
      requests.push({ stop: id });
      status = "stopped";
      unblock();
      return Promise.resolve(null);
    },
    /** @param {string} _id @param {number} after */
    async *events(_id, after) {
      if (after < 1) yield { seq: 1, runId: "run-1", event: { type: "usage", input_tokens: 100, output_tokens: 50, cost_usd: 3.12 } };
      await stopped;
      if (after < 2) yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "stopped" } };
    },
  };
  const bridge = makeBridge(dir, 100, client, updates);
  try {
    const sessionId = await open(bridge, dir);
    const result = await bridge.onRequest("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "repo: someone/else\nbudget: 2.50\nDo the work" }],
    });
    assert.deepEqual(result, { stopReason: "cancelled" });
    assert.equal(requests[0].repo, "someone/else");
    assert.equal(requests[0].prompt, "Do the work");
    assert.deepEqual(requests[1], { stop: "ag_budget" });
    const final = finalText(updates);
    assert.match(final, /^Cloud agent ag_budget stopped\./);
    assert.equal(final.split("\n").at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config maxCostUsd covers follow-up messages after a reload and stops once the running cost is over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-followup-"));
  const stops = /** @type {string[]} */ ([]);
  const messages = /** @type {string[]} */ ([]);
  let phase = 1;
  let status = "running";
  let unblock = () => {};
  const stopped = new Promise((resolve) => (unblock = () => resolve(undefined)));
  const client = {
    createAgent: () => Promise.resolve({ id: "ag_follow", status: "queued" }),
    getAgent: () => Promise.resolve({ id: "ag_follow", status, branch: "test/follow" }),
    message(/** @type {string} */ _id, /** @type {string} */ text) {
      messages.push(text);
      phase = 2;
      status = "running";
      return Promise.resolve(null);
    },
    stop(/** @type {string} */ id) {
      stops.push(id);
      status = "stopped";
      unblock();
      return Promise.resolve(null);
    },
    /** @param {string} _id @param {number} after */
    async *events(_id, after) {
      if (phase === 1) {
        if (after < 1) yield { seq: 1, runId: "run-1", event: { type: "usage", input_tokens: 100, output_tokens: 50, cost_usd: 1.5 } };
        status = "succeeded";
        if (after < 2) yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
        return;
      }
      if (after < 3) yield { seq: 3, runId: "run-2", event: { type: "usage", input_tokens: 100, output_tokens: 50, cost_usd: 1.62 } };
      await stopped;
      if (after < 4) yield { seq: 4, runId: "run-2", event: { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 0.4 } };
      if (after < 5) yield { seq: 5, runId: "run-2", event: { type: "agent.status", status: "stopped" } };
    },
  };
  try {
    const firstUpdates = /** @type {any[]} */ ([]);
    const first = makeBridge(dir, 2.5, client, firstUpdates);
    const sessionId = await open(first, dir);
    assert.deepEqual(
      await first.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "First run" }] }),
      { stopReason: "end_turn" },
    );
    assert.deepEqual(stops, []);
    assert.doesNotMatch(finalText(firstUpdates), /Budget:/);

    const secondUpdates = /** @type {any[]} */ ([]);
    const second = makeBridge(dir, 2.5, client, secondUpdates);
    await second.onRequest("session/load", { sessionId, cwd: dir });
    assert.deepEqual(
      await second.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Follow-up" }] }),
      { stopReason: "cancelled" },
    );
    assert.deepEqual(messages, ["Follow-up"]);
    assert.deepEqual(stops, ["ag_follow"]);
    assert.equal(finalText(secondUpdates).split("\n").at(-1), "Budget: stopped at $3.52, over the $2.50 budget.");

    assert.deepEqual(
      await second.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Another message" }] }),
      { stopReason: "cancelled" },
    );
    assert.deepEqual(messages, ["Follow-up"], "a budget-stopped agent is not sent another run");
    assert.deepEqual(stops, ["ag_follow"], "the stopped agent is not stopped again");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a loaded session with two succeeded runs replays pending usage before a follow-up starts another run", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-reload-message-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = "cas-reload-message";
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "sessions", `${encodeURIComponent(sessionId)}.json`),
    JSON.stringify({
      cwd: dir,
      modelId: "sol",
      agentId: "ag_reload",
      stream: { lastSeq: 1, lastRun: null, statusError: null, costUsd: 2.1, agentStatus: "succeeded", agentStatusRunId: "run-0" },
      linkedPrUrl: null,
      budgetUsd: 2.5,
      budgetStopped: false,
    }),
  );
  const stops = /** @type {string[]} */ ([]);
  const messages = /** @type {string[]} */ ([]);
  const updates = /** @type {any[]} */ ([]);
  let connections = 0;
  const client = {
    getAgent: () => Promise.resolve({ id: "ag_reload", status: "succeeded", branch: "test/reload" }),
    stop: (/** @type {string} */ id) => (stops.push(id), Promise.resolve(null)),
    message: (/** @type {string} */ _id, /** @type {string} */ text) => (messages.push(text), Promise.resolve(null)),
    /** @param {string} _id @param {number} after */
    async *events(_id, after) {
      connections++;
      if (connections === 1) {
        if (after < 2) yield { seq: 2, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
        if (after < 3) yield { seq: 3, runId: "run-1", event: { type: "usage", input_tokens: 100, output_tokens: 50, cost_usd: 1.02 } };
        return;
      }
      if (connections === 2) {
        if (after < 4) yield { seq: 4, runId: "run-1", event: { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 0.4 } };
        if (after < 5) yield { seq: 5, runId: "run-1", event: { type: "agent.status", status: "succeeded" } };
      }
    },
  };
  const bridge = makeBridge(dir, 2.5, client, updates);
  await bridge.onRequest("session/load", { sessionId, cwd: dir });
  await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Follow-up" }] });
  assert.deepEqual(messages, [], "the over-budget follow-up is not posted");
  assert.deepEqual(stops, [], "an already-finished agent is not sent a redundant stop");
  assert.equal(finalText(updates).split("\n").at(-1), "Budget: spent $3.52, over the $2.50 budget.");
});

for (const [name, text] of /** @type {const} */ ([
  ["a reply", "Yes"],
  ["automatic resume", "Continue where you left off. Your last turn was cut short."],
])) {
  test(`a loaded stale-question session replays pending usage before ${name}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-reload-question-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sessionId = "cas-reload-question";
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "sessions", `${encodeURIComponent(sessionId)}.json`),
      JSON.stringify({
        cwd: dir,
        modelId: "sol",
        agentId: "ag_question",
        stream: { lastSeq: 1, lastRun: null, statusError: null, costUsd: 2.1, agentStatus: "needs_input", agentStatusRunId: "run-0" },
        linkedPrUrl: null,
        budgetUsd: 2.5,
        budgetStopped: false,
      }),
    );
    const stops = /** @type {string[]} */ ([]);
    const replies = /** @type {string[]} */ ([]);
    const elicitations = /** @type {string[]} */ ([]);
    const updates = /** @type {any[]} */ ([]);
    let status = "needs_input";
    const client = {
      getAgent: () =>
        Promise.resolve({
          id: "ag_question",
          status,
          branch: "test/question",
          runs: [{ id: "run-1" }],
          ...(status === "needs_input" ? { openQuestions: [{ questionId: "q1", runId: "run-1", question: "Continue?" }] } : {}),
        }),
      stop: (/** @type {string} */ id) => {
        stops.push(id);
        status = "stopped";
        return Promise.resolve(null);
      },
      reply: (/** @type {string} */ _id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        replies.push(`${questionId}:${answer}`);
        return Promise.resolve(null);
      },
      /** @param {string} _id @param {number} after */
      async *events(_id, after) {
        if (after < 2) yield { seq: 2, runId: "run-1", event: { type: "agent.run_started", runId: "run-1", reason: "message" } };
        if (after < 3) yield { seq: 3, runId: "run-1", event: { type: "usage", input_tokens: 100, output_tokens: 50, cost_usd: 1.02 } };
        if (after < 4) yield { seq: 4, runId: "run-1", event: { type: "agent.status", status: "needs_input" } };
        if (after < 5 && status === "stopped") yield { seq: 5, runId: "run-1", event: { type: "agent.status", status: "stopped" } };
      },
    };
    const bridge = makeBridge(dir, 2.5, client, updates, elicitations);
    await bridge.onRequest("session/load", { sessionId, cwd: dir });
    const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.deepEqual(result, { stopReason: "cancelled" });
    assert.deepEqual(elicitations, [], "no question is asked once the budget is spent");
    assert.deepEqual(replies, [], "the over-budget reply is not posted");
    assert.deepEqual(stops, ["ag_question"]);
    assert.equal(finalText(updates).split("\n").at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
  });
}
