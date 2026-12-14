// @ts-check
// Cost budgets: config and brief precedence, the stop, the final message, and follow-up runs.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { finalSummary, initialStreamState, step } from "../src/mapping.mjs";

const AGENT_ID = "ag_budget";
const TERMINAL = new Set(["succeeded", "failed", "stopped"]);

/**
 * A scripted cloud agent that emits usage costs and stops when the bridge asks.
 * @param {{ initialCost?: number, initialSucceeds?: boolean, followUpCost?: number, stopFailures?: number }} [costs]
 */
function fakeCloudAgent({ initialCost = 0, initialSucceeds = true, followUpCost = 0, stopFailures = 0 } = {}) {
  /** @type {{ seq: number, runId: string, event: Record<string, any> }[]} */
  const queue = [];
  /** @type {(() => void) | null} */
  let waiter = null;
  let seq = 0;
  let runNumber = 0;
  let runId = "run-1";
  let stopFailuresLeft = stopFailures;
  /** @type {{ method: string, value?: any }[]} */
  const calls = [];
  const agent = { id: AGENT_ID, status: "queued", openQuestions: [] };
  const wake = () => {
    const resolve = waiter;
    waiter = null;
    resolve?.();
  };
  const publish = (/** @type {Record<string, any>} */ event) => {
    queue.push({ seq: ++seq, runId, event });
    wake();
  };
  const setStatus = (/** @type {string} */ status) => {
    agent.status = status;
    publish({ type: "agent.status", status });
  };
  const startRun = (/** @type {number} */ cost, /** @type {boolean} */ succeeds, /** @type {string} */ reason) => {
    runNumber++;
    runId = `run-${runNumber}`;
    agent.status = "running";
    publish({ type: "agent.run_started", runId, reason });
    publish({ type: "run.started", harness: "opencode", model: "test", effort: "high", repo: "o/r", branch: "cloud-agent/1" });
    if (cost > 0) publish({ type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: cost });
    if (succeeds) {
      publish({ type: "run.finished", status: "succeeded", branch: "cloud-agent/1", pr_url: null, error: null });
      setStatus("succeeded");
    }
  };
  const client = {
    /** @param {any} request */
    async createAgent(request) {
      calls.push({ method: "createAgent", value: request });
      startRun(initialCost, initialSucceeds, "initial");
      return { ...agent };
    },
    async getAgent() {
      return { ...agent, openQuestions: [] };
    },
    /** @param {string} id */
    async stop(id) {
      calls.push({ method: "stop", value: id });
      if (stopFailuresLeft > 0) {
        stopFailuresLeft--;
        throw new Error("transient stop failure");
      }
      if (!TERMINAL.has(agent.status)) {
        publish({ type: "run.finished", status: "cancelled", branch: "cloud-agent/1", pr_url: null, error: "stopped" });
        setStatus("stopped");
      }
      return null;
    },
    /** @param {string} id @param {string} text */
    async message(id, text) {
      calls.push({ method: "message", value: { id, text } });
      startRun(followUpCost, false, "message");
      return null;
    },
    /**
     * @param {string} _id @param {number} after @param {AbortSignal} signal
     * @returns {AsyncGenerator<{ seq: number, runId: string, event: Record<string, any> }>}
     */
    async *events(_id, after, signal) {
      for (;;) {
        if (signal.aborted) return;
        if (queue.length === 0) {
          if (TERMINAL.has(agent.status)) return;
          await new Promise((resolve, reject) => {
            waiter = () => resolve(undefined);
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          continue;
        }
        const envelope = /** @type {{ seq: number, runId: string, event: Record<string, any> }} */ (queue.shift());
        if (envelope.seq <= after) continue;
        yield envelope;
        if (TERMINAL.has(agent.status) && queue.length === 0) return;
      }
    },
  };
  return { client, calls };
}

/**
 * @param {ReturnType<typeof fakeCloudAgent>["client"]} client
 * @param {{ maxCostUsd?: number | null, stateDir: string }} options
 */
function bridgeWithClient(client, options) {
  /** @type {any[]} */
  const updates = [];
  const acp = {
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    request() {
      throw new Error("unexpected ACP request");
    },
  };
  const bridge = createBridge({
    config: /** @type {any} */ ({
      backstageUrl: "http://127.0.0.1:1",
      token: "cat_test",
      stateDir: options.stateDir,
      repo: "o/r",
      base: "main",
      defaultModel: "flash",
      models: [{ id: "flash", name: "Flash", tier: "flash" }],
      ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
    }),
    client: /** @type {any} */ (client),
    acp: () => /** @type {any} */ (acp),
  });
  return { bridge, updates };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");

test("maxCostUsd comes from the config and budget: parses in the brief header", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const write = (/** @type {Record<string, unknown>} */ extra) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://127.0.0.1:1", token: "cat_test", ...extra }));
    return loadConfig(["--config", file], {});
  };
  assert.equal(write({}).maxCostUsd, null);
  assert.equal(write({ maxCostUsd: 2.5 }).maxCostUsd, 2.5);
  assert.throws(() => write({ maxCostUsd: "2.5" }), /maxCostUsd must be/);
  assert.throws(() => write({ maxCostUsd: -1 }), /maxCostUsd must be/);
  assert.throws(() => write({ maxCostUsd: 1.00000006 }), /at most 7 decimal places/);
  assert.deepEqual(parseBrief("repo: o/r\nbase: dev\nbranch: b\nbudget: 2.50\nDo it"), {
    repo: "o/r",
    base: "dev",
    branch: "b",
    budget: 2.5,
    prompt: "Do it",
  });
  assert.throws(() => parseBrief("budget: 1.00000006\nDo it"), /at most 7 decimal places/);
});

test("the brief budget wins over the config and stops the agent over budget with the amounts", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { client, calls } = fakeCloudAgent({ initialCost: 3.12, initialSucceeds: false });
  const { bridge, updates } = bridgeWithClient(client, { maxCostUsd: 0.01, stateDir });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "budget: 2.50\nDo the work" }],
  });

  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(
    calls.filter((c) => c.method === "stop"),
    [{ method: "stop", value: AGENT_ID }],
  );
  assert.equal(calls.find((c) => c.method === "createAgent")?.value.prompt, "Do the work");
  assert.match(
    messageText(updates),
    /Budget: stopped at \$3\.12, over the \$2\.50 budget\./,
  );
});

test("maxCostUsd from the config sets the budget when the brief has none", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { client, calls } = fakeCloudAgent({ initialCost: 3.12, initialSucceeds: false });
  const { bridge, updates } = bridgeWithClient(client, { maxCostUsd: 2.5, stateDir });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Do the work" }],
  });

  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(calls.filter((c) => c.method === "stop").length, 1);
  assert.match(
    messageText(updates),
    /Budget: stopped at \$3\.12, over the \$2\.50 budget\./,
  );
});

test("the budget covers follow-up messages and survives a session reload", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { client, calls } = fakeCloudAgent({ initialCost: 2, initialSucceeds: true, followUpCost: 1.12 });
  const first = bridgeWithClient(client, { stateDir });
  const { sessionId } = /** @type {any} */ (await first.bridge.onRequest("session/new", { cwd: stateDir }));
  const firstResult = await first.bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "budget: 2.50\nStart the work" }],
  });
  assert.deepEqual(firstResult, { stopReason: "end_turn" });
  assert.doesNotMatch(messageText(first.updates), /Budget:/);
  assert.equal(calls.filter((c) => c.method === "stop").length, 0);

  const second = bridgeWithClient(client, { stateDir });
  await second.bridge.onRequest("session/load", { sessionId, cwd: stateDir });
  const secondResult = await second.bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Finish the work" }],
  });
  assert.deepEqual(secondResult, { stopReason: "cancelled" });
  assert.deepEqual(
    calls.filter((c) => c.method === "message").map((c) => c.value.text),
    ["Finish the work"],
  );
  assert.equal(calls.filter((c) => c.method === "stop").length, 1);
  assert.match(
    messageText(second.updates),
    /Budget: stopped at \$3\.12, over the \$2\.50 budget\./,
  );

  await second.bridge.onRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "One more" }],
  });
  assert.deepEqual(
    calls.filter((c) => c.method === "message").map((c) => c.value.text),
    ["Finish the work"],
    "no new run starts after the lifetime budget is spent",
  );
  assert.equal(calls.filter((c) => c.method === "stop").length, 1, "no extra stop call");
});

test("a transient stop failure is retried, and a succeeded agent does not claim a budget stop", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const retried = fakeCloudAgent({ initialCost: 3.12, initialSucceeds: false, stopFailures: 1 });
  const first = bridgeWithClient(retried.client, { maxCostUsd: 2.5, stateDir });
  const { sessionId } = /** @type {any} */ (await first.bridge.onRequest("session/new", { cwd: stateDir }));
  await first.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Do it" }] });
  assert.equal(retried.calls.filter((c) => c.method === "stop").length, 2);
  assert.match(messageText(first.updates), /Budget: stopped at \$3\.12, over the \$2\.50 budget\./);

  const succeededDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(succeededDir, { recursive: true, force: true }));
  const succeeded = fakeCloudAgent({ initialCost: 3.12, initialSucceeds: true });
  const second = bridgeWithClient(succeeded.client, { maxCostUsd: 2.5, stateDir: succeededDir });
  const { sessionId: other } = /** @type {any} */ (await second.bridge.onRequest("session/new", { cwd: succeededDir }));
  await second.bridge.onRequest("session/prompt", { sessionId: other, prompt: [{ type: "text", text: "Do it" }] });
  assert.doesNotMatch(messageText(second.updates), /Budget:/, "an already succeeded agent was not stopped for budget");
  assert.equal(succeeded.calls.filter((c) => c.method === "stop").length, 0);
});

test("costs add in decimal units and the final message keeps real amounts", () => {
  const events = [
    { seq: 1, runId: "run-1", event: { type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: 0.1 } },
    { seq: 2, runId: "run-1", event: { type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: 0.2 } },
  ];
  let state = initialStreamState();
  for (const envelope of events) state = step(state, envelope).state;
  assert.equal(state.costUsd, 0.3);

  const exact = finalSummary({ id: AGENT_ID, status: "stopped" }, null, null, { costUsd: 0.102, budgetUsd: 0.101 });
  assert.match(exact.content.text, /Budget: stopped at \$0\.102, over the \$0\.101 budget\./);
  const example = finalSummary({ id: AGENT_ID, status: "stopped" }, null, null, { costUsd: 3.12, budgetUsd: 2.5 });
  assert.match(example.content.text, /Budget: stopped at \$3\.12, over the \$2\.50 budget\./);
});
