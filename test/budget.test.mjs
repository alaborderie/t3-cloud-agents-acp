// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";

/** @typedef {{ type: string, [key: string]: any }} Event */

const RESUME = "Continue where you left off.";
const TERMINAL = new Set(["succeeded", "failed", "stopped"]);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tempDir = () => fs.mkdtempSync(path.join(root, "s-"));

/** @param {number} cost_usd @returns {Event} */
const usage = (cost_usd) => ({ type: "usage", input_tokens: 10, output_tokens: 5, cost_usd });
/** @param {string} status @returns {Event} */
const status = (status) => ({ type: "agent.status", status });
/** @param {string} text @returns {Event} */
const says = (text) => ({ type: "assistant.message", text });
const question = { questionId: "q1", runId: "run-1", question: "Delete it?", options: ["yes", "no"] };

/** @param {Event[][]} runs @param {{ wholeRunAtOnce?: boolean, beforeEachStop?: (() => Promise<void>)[] }} [options] */
function backstage(runs, { wholeRunAtOnce = false, beforeEachStop = [] } = {}) {
  /** @type {[string, ...any[]][]} */
  const calls = [];
  /** @type {{ seq: number, runId: string, event: Event }[]} */
  const log = [];
  /** @type {Event[]} */
  let script = [];
  let current = "queued";
  let run = 0;

  /** @param {Event} event */
  const produce = (event) => {
    log.push({ seq: log.length + 1, runId: `run-${run}`, event });
    if (event.type === "agent.status") current = event.status;
  };
  const startRun = () => {
    script = [...(runs[run++] ?? assert.fail(`no script for run ${run}`))];
    current = "running";
    if (wholeRunAtOnce) for (const event of script.splice(0)) produce(event);
  };
  const view = () => ({ id: "ag_1", status: current, openQuestions: current === "needs_input" ? [question] : [] });

  const client = {
    createAgent: async (/** @type {any} */ request) => (calls.push(["createAgent", request]), startRun(), { ...view(), status: "queued" }),
    getAgent: async () => view(),
    reply: async (/** @type {any[]} */ ...args) => (calls.push(["reply", ...args]), startRun()),
    message: async (/** @type {any[]} */ ...args) => (calls.push(["message", ...args]), startRun()),
    async stop(/** @type {string} */ id) {
      calls.push(["stop", id]);
      await beforeEachStop.shift()?.();
      if (TERMINAL.has(current)) return;
      script = [];
      produce(status("stopped"));
    },
    async *events(/** @type {string} */ _id, /** @type {number} */ after) {
      for (let cursor = Math.max(after, 0); ; cursor++) {
        if (cursor === log.length) {
          const next = script.shift();
          if (!next) return;
          produce(next);
        }
        yield log[cursor];
      }
    },
  };
  return { client, calls, count: (/** @type {string} */ name) => calls.filter(([call]) => call === name).length };
}

/**
 * @param {ReturnType<typeof backstage>} server
 * @param {{ maxCostUsd?: number | null, stateDir?: string }} [options]
 */
function startBridge(server, { maxCostUsd = null, stateDir = tempDir() } = {}) {
  /** @type {any[]} */
  const updates = [];
  /** @type {string[]} */
  const asked = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", maxCostUsd, defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }] },
    client: /** @type {any} */ (server.client),
    acp: () => /** @type {any} */ ({
      notify: (/** @type {string} */ _method, /** @type {any} */ params) => updates.push(params.update),
      request: async (/** @type {string} */ method) => (asked.push(method), { action: "accept", content: { q1: "yes" } }),
    }),
  });
  return {
    asked,
    stateDir,
    open: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId,
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    prompt: (/** @type {string} */ sessionId, /** @type {string} */ text) =>
      bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    messages: () => updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text),
  };
}

/** @param {ReturnType<typeof backstage>} server @param {number | null} maxCostUsd */
async function runOnce(server, maxCostUsd, brief = "Do the task") {
  const t3 = startBridge(server, { maxCostUsd });
  const sessionId = await t3.open();
  const result = await t3.prompt(sessionId, brief);
  return { ...t3, sessionId, result, final: t3.messages().at(-1) };
}

const stoppedAt = (/** @type {string} */ cost, /** @type {string} */ budget) =>
  `Cloud agent ag_1 stopped.\nPR: none\nBudget: stopped at $${cost}, over the $${budget} budget.`;

test("the config budget stops an agent whose cost goes over it", async () => {
  const server = backstage([[usage(1.5), usage(1.62), says("more work"), status("succeeded")]]);
  const { result, final, messages } = await runOnce(server, 2.5);
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(final, stoppedAt("3.12", "2.50"));
  assert.equal(server.count("stop"), 1);
  assert.doesNotMatch(messages().join(""), /more work/);
});

test("the budget header wins over the config and stays out of the prompt", async () => {
  const lower = backstage([[usage(3.12), status("succeeded")]]);
  assert.equal((await runOnce(lower, 100, "repo: o/other\nBudget: 2.50\nbranch: feat/x\nDo the task")).final, stoppedAt("3.12", "2.50"));
  const request = lower.calls[0][1];
  assert.deepEqual([request.repo, request.branch, request.prompt, request.title], ["o/other", "feat/x", "Do the task", "Do the task"]);

  const higher = backstage([[usage(3.12), status("succeeded")]]);
  assert.equal((await runOnce(higher, 2.5, "budget: 5\nDo the task")).final, "Cloud agent ag_1 succeeded.\nPR: none");
  assert.equal(higher.count("stop"), 0);
});

test("an agent without a budget is never stopped", async () => {
  const server = backstage([[usage(5_000), status("succeeded")]]);
  assert.equal((await runOnce(server, null)).final, "Cloud agent ag_1 succeeded.\nPR: none");
  assert.equal(server.count("stop"), 0);
});

test("a cost that adds up to exactly the budget is not over it", async () => {
  const server = backstage([[usage(0.1), usage(0.2), status("succeeded")]]);
  assert.equal((await runOnce(server, null, "budget: 0.30\nDo the task")).final, "Cloud agent ag_1 succeeded.\nPR: none");
  assert.equal(server.count("stop"), 0);
});

for (const [cost, budget, shownCost, shownBudget] of /** @type {const} */ ([
  [2.504, 2.5, "2.504", "2.50"],
  [2.51, 2.505, "2.51", "2.505"],
  [1234.5, 1000, "1234.50", "1000.00"],
])) {
  test(`a cost of ${cost} over a budget of ${budget} reads as more than the budget`, async () => {
    const server = backstage([[usage(cost), status("succeeded")]]);
    assert.equal((await runOnce(server, budget)).final, stoppedAt(shownCost, shownBudget));
  });
}

test("the budget covers the follow-up runs too", async () => {
  const server = backstage([
    [usage(1.5), status("succeeded")],
    [usage(1.62), says("more work"), status("succeeded")],
  ]);
  const { sessionId, prompt, messages, final } = await runOnce(server, 2.5);
  assert.equal(final, "Cloud agent ag_1 succeeded.\nPR: none");
  assert.equal(server.count("stop"), 0);
  assert.deepEqual(await prompt(sessionId, "Now the tests"), { stopReason: "cancelled" });
  assert.deepEqual(server.calls.filter(([call]) => call === "message"), [["message", "ag_1", "Now the tests"]]);
  assert.equal(messages().at(-1), stoppedAt("3.12", "2.50"));
});

test("a follow-up after the budget is spent is not sent, and the thread says so", async () => {
  const server = backstage([[usage(3.12), status("succeeded")]]);
  const { sessionId, prompt, messages } = await runOnce(server, 2.5);
  const before = messages().length;
  await prompt(sessionId, "Go on");
  const [notice, final, ...rest] = messages().slice(before);
  assert.match(notice, /not sent.*over its budget.*\n\n$/);
  assert.equal(final, stoppedAt("3.12", "2.50"));
  assert.deepEqual(rest, []);
  assert.equal(server.count("message"), 0);
});

/** @param {ReturnType<typeof backstage>} server @param {number | null} laterMaxCostUsd */
async function restartBeforeStop(server, laterMaxCostUsd) {
  const first = startBridge(server, { maxCostUsd: 2.5 });
  const sessionId = await first.open();
  void first.prompt(sessionId, "Do the task");
  for (let i = 0; i < 100 && server.count("stop") === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.count("stop"), 1, "the first bridge asked for a stop");
  const second = startBridge(server, { maxCostUsd: laterMaxCostUsd, stateDir: first.stateDir });
  await second.load(sessionId);
  return { ...second, sessionId };
}
const never = () => new Promise(() => {});

for (const laterMaxCostUsd of [2.5, 100, null]) {
  test(`a restart before the stop landed stops the agent, with maxCostUsd ${laterMaxCostUsd} in the config by then`, async () => {
    const server = backstage([[usage(3.12), status("succeeded")]], { beforeEachStop: [never] });
    const { prompt, sessionId, messages } = await restartBeforeStop(server, laterMaxCostUsd);
    assert.deepEqual(await prompt(sessionId, RESUME), { stopReason: "cancelled" });
    assert.equal(server.count("stop"), 2);
    assert.deepEqual(messages(), [stoppedAt("3.12", "2.50")]);
  });
}

test("a session from before budgets existed has no budget", async () => {
  const server = backstage([[usage(3.12), status("succeeded")], [usage(1), status("succeeded")]]);
  const { sessionId, stateDir } = await runOnce(server, null);
  const file = path.join(stateDir, "sessions", `${sessionId}.json`);
  const { maxCostUsd: _, ...record } = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify(record));
  const later = startBridge(server, { maxCostUsd: 2.5, stateDir });
  await later.load(sessionId);
  assert.deepEqual(await later.prompt(sessionId, "Go on"), { stopReason: "end_turn" });
  assert.equal(server.count("message"), 1);
  assert.equal(server.count("stop"), 0);
});

test("a stop request that fails once is sent again", async () => {
  const unavailable = async () => {
    throw Object.assign(new Error("Backstage POST /agents/ag_1/stop returned 503: upstream reset"), { status: 503 });
  };
  const server = backstage([[usage(3.12), status("succeeded")]], { beforeEachStop: [unavailable] });
  assert.equal((await runOnce(server, 2.5)).final, stoppedAt("3.12", "2.50"));
  assert.equal(server.count("stop"), 2);
});

test("an agent that needs input while over budget gets no question and no answer", async () => {
  const run = [usage(3.12), status("needs_input")];
  const live = backstage([run], { wholeRunAtOnce: true });
  const { asked, final } = await runOnce(live, 2.5);
  assert.deepEqual(asked, []);
  assert.equal(live.count("reply"), 0);
  assert.equal(final, stoppedAt("3.12", "2.50"));

  for (const text of [RESUME, "yes, delete it"]) {
    const server = backstage([run], { wholeRunAtOnce: true, beforeEachStop: [never] });
    const resumed = await restartBeforeStop(server, 2.5);
    await resumed.prompt(resumed.sessionId, text);
    assert.deepEqual(resumed.asked, [], text);
    assert.equal(server.count("reply"), 0, text);
    assert.equal(resumed.messages().at(-1), stoppedAt("3.12", "2.50"), text);
  }
});

test("an agent that succeeds before the stop lands finished over the budget", async () => {
  const server = backstage([[usage(3.12), status("succeeded")]], { wholeRunAtOnce: true });
  const { result, final } = await runOnce(server, 2.5);
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(final, "Cloud agent ag_1 succeeded.\nPR: none\nBudget: finished at $3.12, over the $2.50 budget.");
});

test("an agent that fails over budget shows the budget before the error", async () => {
  const server = backstage([[usage(3.12), { type: "agent.status", status: "failed", error: "boom" }]], { wholeRunAtOnce: true });
  const t3 = startBridge(server, { maxCostUsd: 2.5 });
  await assert.rejects(t3.prompt(await t3.open(), "Do the task"), /boom/);
  assert.equal(t3.messages().at(-1), "Cloud agent ag_1 failed.\nPR: none\nBudget: finished at $3.12, over the $2.50 budget.\nError: boom");
});

test("loadConfig reads maxCostUsd and rejects a value that is not a USD amount above 0", () => {
  const file = path.join(tempDir(), "config.json");
  const load = (/** @type {string} */ fields) => {
    fs.writeFileSync(file, `{ "backstageUrl": "http://b", "token": "cat_x"${fields} }`);
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(""), null);
  assert.equal(load(`, "maxCostUsd": null`), null);
  assert.equal(load(`, "maxCostUsd": 2.5`), 2.5);
  for (const [json, shown] of [["0", "0"], ["-1", "-1"], ["1e999", "Infinity"], ["true", "true"], [`"$2.50"`, "$2.50"], [`""`, ""]]) {
    assert.throws(() => load(`, "maxCostUsd": ${json}`), (/** @type {Error} */ error) => error.message.includes("maxCostUsd") && error.message.includes(`"${shown}"`), json);
  }
});

test("parseBrief reads the budget header next to the others", () => {
  assert.deepEqual(parseBrief("base: main\nBUDGET: 2.50\nrepo: o/r\n\nDo it\nbudget: 9"), {
    base: "main",
    maxCostUsd: 2.5,
    repo: "o/r",
    prompt: "Do it\nbudget: 9",
  });
  assert.equal(parseBrief("Do it").maxCostUsd, undefined);
});

for (const value of ["$2.50", "0", "-1", "2,50", "Infinity", "none"]) {
  test(`the header budget: ${value} is rejected before an agent is created`, async () => {
    const server = backstage([]);
    const t3 = startBridge(server, { maxCostUsd: 2.5 });
    await assert.rejects(
      t3.prompt(await t3.open(), `budget: ${value}\nDo the task`),
      (/** @type {Error} */ error) => error.message.includes("budget:") && error.message.includes(`"${value}"`),
    );
    assert.deepEqual(server.calls, []);
  });
}
