// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";

test("maxCostUsd is optional in the config, and the brief's budget line sets one agent's budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-config-"));
  try {
    const token = path.join(dir, "token");
    fs.writeFileSync(token, "cat_test\n");
    const file = path.join(dir, "config.json");
    const base = { backstageUrl: "http://127.0.0.1:1", tokenFile: token };
    fs.writeFileSync(file, JSON.stringify(base));
    assert.equal(loadConfig(["--config", file], {}).maxCostUsd, null);
    fs.writeFileSync(file, JSON.stringify({ ...base, maxCostUsd: 2.5 }));
    assert.equal(loadConfig(["--config", file], {}).maxCostUsd, 2.5);
    assert.deepEqual(parseBrief("repo: o/r\nbase: main\nbranch: feat/x\nbudget: 2.50\nDo it"), {
      repo: "o/r",
      base: "main",
      branch: "feat/x",
      budget: 2.5,
      prompt: "Do it",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A scripted cloud agent that charges each run's costs and stops when asked.
 * @param {number | null} configBudget @param {number[][]} costs
 */
function budgetHarness(configBudget, costs) {
  /** @type {any[]} */
  const updates = [];
  /** @type {{ method: string, body?: unknown }[]} */
  const calls = [];
  let status = "queued";
  let run = 0;
  let stopped = false;
  let seq = 0;
  /** @type {{ seq: number, runId: string, event: any }[][]} */
  const logs = [];
  const agent = () => ({ id: "ag_budget", status, branch: "cloud/budget", openQuestions: [] });
  const acp = {
    /** @param {string} _method @param {any} params */
    notify(_method, params) {
      updates.push(params.update);
    },
    request: async () => ({ action: "cancel" }),
  };
  const client = /** @type {any} */ ({
    async createAgent(/** @type {unknown} */ request) {
      calls.push({ method: "createAgent", body: request });
      status = "running";
      return agent();
    },
    async getAgent() {
      return agent();
    },
    async reply() {
      return agent();
    },
    async message(/** @type {string} */ _id, /** @type {string} */ text) {
      calls.push({ method: "message", body: { text } });
      run++;
      status = "running";
      return agent();
    },
    async stop(/** @type {string} */ id) {
      calls.push({ method: "stop", body: { id } });
      stopped = true;
      status = "stopped";
      return agent();
    },
    async *events(/** @type {string} */ _id, /** @type {number} */ after = -1) {
      const currentRun = run;
      const runId = `run-${currentRun + 1}`;
      const log = (logs[currentRun] ??= []);
      const push = (/** @type {any} */ event) => {
        const envelope = { seq: ++seq, runId, event };
        log.push(envelope);
        return envelope;
      };
      if (log.length === 0) push({ type: "agent.run_started", runId, reason: currentRun === 0 ? "initial" : "message" });
      for (;;) {
        const next = log.find((envelope) => envelope.seq > after);
        if (next) {
          after = next.seq;
          yield next;
          continue;
        }
        if (log.some((envelope) => envelope.event.type === "run.finished")) return;
        if (stopped) {
          push({ type: "run.finished", status: "cancelled", branch: "cloud/budget", pr_url: null, error: null });
          push({ type: "agent.status", status: "stopped" });
          continue;
        }
        const usages = log.filter((envelope) => envelope.event.type === "usage").length;
        const runCosts = costs[currentRun] ?? [];
        if (usages < runCosts.length) {
          push({ type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: runCosts[usages] });
          continue;
        }
        push({ type: "run.finished", status: "succeeded", branch: "cloud/budget", pr_url: null, error: null });
        status = "succeeded";
        push({ type: "agent.status", status: "succeeded" });
      }
    },
  });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  const bridge = createBridge({
    config: {
      backstageUrl: "",
      token: "",
      stateDir,
      repo: "o/r",
      base: "main",
      defaultModel: "flash",
      models: [{ id: "flash", name: "Flash", tier: "flash" }],
      maxCostUsd: configBudget,
    },
    client,
    acp: () => /** @type {any} */ (acp),
  });
  const text = () => updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  return { bridge, updates, calls, text, cleanup: () => fs.rmSync(stateDir, { recursive: true, force: true }) };
}

test("the brief's budget wins over the config and covers follow-up messages", async () => {
  const h = budgetHarness(1, [[1.5], [1.62]]);
  try {
    const { sessionId } = /** @type {any} */ (await h.bridge.onRequest("session/new", { cwd: os.tmpdir() }));
    const first = await h.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "budget: 2.50\nFirst task" }] });
    assert.deepEqual(first, { stopReason: "end_turn" });
    const create = /** @type {any} */ (h.calls.find((c) => c.method === "createAgent"));
    assert.equal(create.body.prompt, "First task", "the budget header is removed from the prompt");
    assert.equal(h.calls.filter((c) => c.method === "stop").length, 0, "1.50 is under the brief's 2.50 budget, even over the config's 1.00");

    const second = await h.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Follow up" }] });
    assert.deepEqual(second, { stopReason: "cancelled" });
    assert.deepEqual(
      h.calls.filter((c) => c.method === "stop").map((c) => c.body),
      [{ id: "ag_budget" }],
      "the cumulative 3.12 stops the agent once",
    );
    assert.match(h.text(), /Budget: stopped at \$3\.12, over the \$2\.50 budget\.\n?$/);
  } finally {
    h.cleanup();
  }
});

test("decimal costs that add up to the budget do not stop the agent", async () => {
  const h = budgetHarness(0.3, [[0.1, 0.2]]);
  try {
    const { sessionId } = /** @type {any} */ (await h.bridge.onRequest("session/new", { cwd: os.tmpdir() }));
    const result = await h.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Exact budget" }] });
    assert.deepEqual(result, { stopReason: "end_turn" });
    assert.equal(h.calls.filter((c) => c.method === "stop").length, 0);
  } finally {
    h.cleanup();
  }
});

test("maxCostUsd from the config sets the budget when the brief has no budget line", async () => {
  const h = budgetHarness(2.5, [[3.12]]);
  try {
    const { sessionId } = /** @type {any} */ (await h.bridge.onRequest("session/new", { cwd: os.tmpdir() }));
    const result = await h.bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Spend" }] });
    assert.deepEqual(result, { stopReason: "cancelled" });
    assert.deepEqual(h.calls.filter((c) => c.method === "stop").map((c) => c.body), [{ id: "ag_budget" }]);
    assert.match(h.text(), /Budget: stopped at \$3\.12, over the \$2\.50 budget\.\n?$/);
  } finally {
    h.cleanup();
  }
});
