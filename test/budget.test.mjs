// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { finalSummary } from "../src/mapping.mjs";

/** @param {import("node:test").TestContext} t @param {string} prefix */
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {string} stateDir @param {number | null} maxCostUsd */
const configOf = (stateDir, maxCostUsd) => ({
  backstageUrl: "http://127.0.0.1:1",
  token: "cat_test",
  stateDir,
  repo: "owner/repo",
  base: "main",
  defaultModel: "flash",
  models: [{ id: "flash", name: "Cloud flash", tier: "flash" }],
  maxCostUsd,
});

/** @param {number} seq @param {any} event @param {string} [runId] */
const envelope = (seq, event, runId = "run-1") => ({ seq, runId, event });

/** @param {number} seq @param {number} costUsd */
const usage = (seq, costUsd) =>
  envelope(seq, { type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: costUsd });

/** @param {number} seq @param {string} status @param {any} [extra] */
const status = (seq, status, extra = {}) => envelope(seq, { type: "agent.status", status, ...extra });

/**
 * @param {number} seq
 * @param {"succeeded" | "failed" | "cancelled"} status
 * @param {string} branch
 * @param {string | null} [prUrl]
 */
const finished = (seq, status, branch, prUrl = null) =>
  envelope(seq, { type: "run.finished", status, branch, pr_url: prUrl, error: null });

/**
 * @param {{
 *   events: (call: number, agent: any, after: number) => any[],
 *   onStop?: (agent: any) => void,
 *   initialStatus?: string,
 * }} options
 */
function makeClient(options) {
  /** @type {{ create: any[], stop: string[], message: { id: string, text: string }[], reply: { id: string, questionId: string, answer: string }[], events: { id: string, after: number, call: number }[] }} */
  const calls = { create: [], stop: [], message: [], reply: [], events: [] };
  const agent = {
    id: "ag_budget",
    status: options.initialStatus ?? "running",
    branch: "cloud-agent/budget",
    prUrl: null,
    openQuestions: /** @type {any[]} */ ([]),
  };
  let eventCalls = 0;
  const client = {
    /** @param {any} request */
    async createAgent(request) {
      calls.create.push(request);
      agent.status = "running";
      return { ...agent, openQuestions: [...agent.openQuestions] };
    },
    /** @param {string} id */
    async getAgent(id) {
      return { ...agent, id, openQuestions: [...agent.openQuestions] };
    },
    /** @param {string} id */
    async stop(id) {
      calls.stop.push(id);
      options.onStop?.(agent);
      return null;
    },
    /** @param {string} id @param {string} text */
    async message(id, text) {
      calls.message.push({ id, text });
      return null;
    },
    /** @param {string} id @param {string} questionId @param {string} answer */
    async reply(id, questionId, answer) {
      calls.reply.push({ id, questionId, answer });
      return null;
    },
    /**
     * @param {string} id @param {number} after @param {AbortSignal} signal
     * @returns {AsyncGenerator<any>}
     */
    async *events(id, after, signal) {
      const call = eventCalls++;
      calls.events.push({ id, after, call });
      const list = options.events(call, agent, after);
      for (const item of list) {
        if (item.seq <= after) continue;
        if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
        if (item.event.type === "agent.status") agent.status = item.event.status;
        yield item;
      }
    },
  };
  return { client, calls, agent };
}

/** @returns {{ updates: any[], elicitations: any[], acp: any }} */
function makeAcp() {
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const elicitations = [];
  const acp = {
    updates,
    elicitations,
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method @param {any} params */
    request(method, params) {
      if (method !== "elicitation/create") throw new Error(`unexpected ACP request ${method}`);
      elicitations.push(params);
      return Promise.resolve({ action: "accept", content: {} });
    },
  };
  return { updates, elicitations, acp };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");

/** @param {any[]} updates */
const finalMessage = (updates) => updates.at(-1)?.content?.text ?? "";

/** @param {any[]} updates */
const hasBudgetLine = (updates) => /^Budget: /m.test(messageText(updates));

/** @param {string} text */
const prompt = (text) => [{ type: "text", text }];

test("loadConfig reads maxCostUsd, defaults to null, and rejects invalid values", (t) => {
  const dir = tempDir(t, "budget-config-");
  const file = path.join(dir, "config.json");
  /** @param {Record<string, unknown>} extra */
  const load = (extra) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://backstage.test", token: "cat_test", ...extra }));
    return loadConfig(["--config", file], {});
  };
  assert.equal(load({ maxCostUsd: 2.5 }).maxCostUsd, 2.5);
  assert.equal(load({ maxCostUsd: 0 }).maxCostUsd, 0);
  assert.equal(load({}).maxCostUsd, null);
  assert.equal(load({ maxCostUsd: null }).maxCostUsd, null);
  assert.throws(() => load({ maxCostUsd: -0.01 }), /Invalid maxCostUsd.*finite non-negative/);
  assert.throws(() => load({ maxCostUsd: "2.50" }), /Invalid maxCostUsd.*finite non-negative/);
  assert.throws(() => load({ maxCostUsd: true }), /Invalid maxCostUsd.*finite non-negative/);
});

test("parseBrief parses and validates the budget header and strips it from the prompt", () => {
  const brief = parseBrief("repo: someone/else\nbudget: 2.50\nDo work");
  assert.equal(brief.repo, "someone/else");
  assert.equal(brief.budget, 2.5);
  assert.equal(brief.prompt, "Do work");
  assert.throws(() => parseBrief("budget: -1\nDo work"), /Invalid brief budget/);
  assert.throws(() => parseBrief("budget: nope\nDo work"), /Invalid brief budget/);
  assert.throws(() => parseBrief("budget: Infinity\nDo work"), /Invalid brief budget/);
});

test("the final message puts the Budget line after an error when both appear", () => {
  const summary = finalSummary({ id: "ag_budget", status: "stopped" }, null, "cancelled", 3.123, 2.5);
  assert.equal(
    summary.content.text,
    "Cloud agent ag_budget stopped.\nPR: none\nError: cancelled\nBudget: stopped at $3.12, over the $2.50 budget.",
  );
});

test("a config budget stops the agent once and the final message has the exact Budget line", async (t) => {
  const stateDir = tempDir(t, "budget-config-stop-");
  const { client, calls } = makeClient({
    events: () => [
      usage(1, 3.12),
      usage(2, 0),
      finished(3, "cancelled", "cloud-agent/budget"),
      status(4, "stopped"),
    ],
    onStop: (agent) => {
      agent.status = "stopped";
    },
  });
  const acp = makeAcp();
  const bridge = createBridge({ config: configOf(stateDir, 2.5), client: /** @type {any} */ (client), acp: () => acp.acp });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Do work") });
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(calls.stop, ["ag_budget"], "one stop call for the whole follow");
  assert.equal(
    finalMessage(acp.updates),
    "Cloud agent ag_budget stopped.\nBranch: cloud-agent/budget\nPR: none\nBudget: stopped at $3.12, over the $2.50 budget.",
  );
});

test("a brief budget wins over config, is stripped, and only stops when the brief budget is exceeded", async (t) => {
  const higherDir = tempDir(t, "budget-brief-higher-");
  const higher = makeClient({
    events: () => [
      usage(1, 3.12),
      finished(2, "succeeded", "cloud-agent/higher"),
      status(3, "succeeded"),
    ],
  });
  const higherAcp = makeAcp();
  const higherBridge = createBridge({
    config: configOf(higherDir, 2.5),
    client: /** @type {any} */ (higher.client),
    acp: () => higherAcp.acp,
  });
  const higherSession = /** @type {string} */ (
    (/** @type {any} */ (await higherBridge.onRequest("session/new", { cwd: higherDir }))).sessionId
  );
  const higherResult = await higherBridge.onRequest("session/prompt", {
    sessionId: higherSession,
    prompt: prompt("budget: 5.00\nDo work"),
  });
  assert.deepEqual(higherResult, { stopReason: "end_turn" });
  assert.equal(higher.calls.create[0].prompt, "Do work", "the budget line is stripped from the prompt");
  assert.deepEqual(higher.calls.stop, [], "cost between the two budgets does not stop");
  assert.equal(hasBudgetLine(higherAcp.updates), false);

  const lowerDir = tempDir(t, "budget-brief-lower-");
  const lower = makeClient({
    events: () => [
      usage(1, 1.5),
      usage(2, 0),
      finished(3, "cancelled", "cloud-agent/lower"),
      status(4, "stopped"),
    ],
    onStop: (agent) => {
      agent.status = "stopped";
    },
  });
  const lowerAcp = makeAcp();
  const lowerBridge = createBridge({
    config: configOf(lowerDir, 5),
    client: /** @type {any} */ (lower.client),
    acp: () => lowerAcp.acp,
  });
  const lowerSession = /** @type {string} */ (
    (/** @type {any} */ (await lowerBridge.onRequest("session/new", { cwd: lowerDir }))).sessionId
  );
  const lowerResult = await lowerBridge.onRequest("session/prompt", {
    sessionId: lowerSession,
    prompt: prompt("budget: 1.00\nDo work"),
  });
  assert.deepEqual(lowerResult, { stopReason: "cancelled" });
  assert.equal(lower.calls.create[0].prompt, "Do work", "the budget line is stripped from the prompt");
  assert.deepEqual(lower.calls.stop, ["ag_budget"]);
  assert.match(finalMessage(lowerAcp.updates), /^Budget: stopped at \$1\.50, over the \$1\.00 budget\.$/m);
});

test("running cost accumulates across follow-up runs and stops on the cumulative total", async (t) => {
  const stateDir = tempDir(t, "budget-followup-");
  const { client, calls } = makeClient({
    events: (call) =>
      call === 0
        ? [usage(1, 1.2), finished(2, "succeeded", "cloud-agent/budget"), status(3, "succeeded")]
        : [
            usage(4, 1.5),
            usage(5, 0),
            finished(6, "cancelled", "cloud-agent/budget"),
            status(7, "stopped"),
          ],
    onStop: (agent) => {
      agent.status = "stopped";
    },
  });
  const acp = makeAcp();
  const bridge = createBridge({ config: configOf(stateDir, 2.5), client: /** @type {any} */ (client), acp: () => acp.acp });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));

  const first = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("First") });
  assert.deepEqual(first, { stopReason: "end_turn" });
  assert.deepEqual(calls.stop, [], "the first run is under budget");
  assert.equal(hasBudgetLine(acp.updates), false);

  const second = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Follow up") });
  assert.deepEqual(second, { stopReason: "cancelled" });
  assert.deepEqual(calls.message, [{ id: "ag_budget", text: "Follow up" }]);
  assert.deepEqual(calls.stop, ["ag_budget"], "one stop call for the follow-up");
  assert.equal(
    finalMessage(acp.updates),
    "Cloud agent ag_budget stopped.\nBranch: cloud-agent/budget\nPR: none\nBudget: stopped at $2.70, over the $2.50 budget.",
  );
});

test("the session budget and running cost survive session/load even when config changes", async (t) => {
  const stateDir = tempDir(t, "budget-load-");
  const { client, calls } = makeClient({
    events: (call) =>
      call === 0
        ? [usage(1, 1.2), finished(2, "succeeded", "cloud-agent/budget"), status(3, "succeeded")]
        : [
            usage(4, 1.5),
            usage(5, 0),
            finished(6, "cancelled", "cloud-agent/budget"),
            status(7, "stopped"),
          ],
    onStop: (agent) => {
      agent.status = "stopped";
    },
  });
  const firstAcp = makeAcp();
  const first = createBridge({
    config: configOf(stateDir, 2.5),
    client: /** @type {any} */ (client),
    acp: () => firstAcp.acp,
  });
  const { sessionId } = /** @type {any} */ (await first.onRequest("session/new", { cwd: stateDir }));
  assert.deepEqual(await first.onRequest("session/prompt", { sessionId, prompt: prompt("First") }), {
    stopReason: "end_turn",
  });

  const secondAcp = makeAcp();
  const second = createBridge({
    config: configOf(stateDir, null),
    client: /** @type {any} */ (client),
    acp: () => secondAcp.acp,
  });
  await second.onRequest("session/load", { sessionId, cwd: stateDir });
  const result = await second.onRequest("session/prompt", { sessionId, prompt: prompt("Follow up") });
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(calls.stop, ["ag_budget"], "the loaded session keeps its original budget");
  assert.equal(
    finalMessage(secondAcp.updates),
    "Cloud agent ag_budget stopped.\nBranch: cloud-agent/budget\nPR: none\nBudget: stopped at $2.70, over the $2.50 budget.",
  );
});

test("a follow starting over budget stops and finishes without replying, messaging, or asking", async (t) => {
  const stateDir = tempDir(t, "budget-start-over-");
  const { client, calls, agent } = makeClient({
    events: () => [
      usage(1, 3.12),
      usage(2, 0),
      finished(3, "succeeded", "cloud-agent/budget"),
      status(4, "succeeded"),
    ],
    onStop: (a) => {
      a.status = "stopped";
    },
  });
  const acp = makeAcp();
  const bridge = createBridge({ config: configOf(stateDir, 2.5), client: /** @type {any} */ (client), acp: () => acp.acp });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("First") });
  assert.deepEqual(calls.stop, ["ag_budget"], "the first follow stopped when cost went over");
  const stopsBefore = calls.stop.length;

  agent.status = "needs_input";
  agent.openQuestions = [{ questionId: "q1", runId: "run-1", question: "Continue?" }];
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Another message") });
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(calls.stop.length - stopsBefore, 1, "one stop for the follow that starts over budget");
  assert.deepEqual(calls.message, [], "no message was sent");
  assert.deepEqual(calls.reply, [], "no reply was sent");
  assert.equal(acp.elicitations.length, 0, "no question was asked");
});

test("an agent with no budget never stops for cost", async (t) => {
  const stateDir = tempDir(t, "budget-none-");
  const { client, calls } = makeClient({
    events: () => [
      usage(1, 100),
      usage(2, 50),
      finished(3, "succeeded", "cloud-agent/no-budget"),
      status(4, "succeeded"),
    ],
  });
  const acp = makeAcp();
  const bridge = createBridge({ config: configOf(stateDir, null), client: /** @type {any} */ (client), acp: () => acp.acp });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Spend freely") });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(calls.stop, []);
  assert.equal(hasBudgetLine(acp.updates), false);
});

test("an old saved session without budgetUsd loads with no budget", async (t) => {
  const stateDir = tempDir(t, "budget-old-record-");
  const { client, calls } = makeClient({
    events: (call) =>
      call === 0
        ? [usage(1, 1.2), finished(2, "succeeded", "cloud-agent/budget"), status(3, "succeeded")]
        : [usage(4, 10), finished(5, "succeeded", "cloud-agent/budget"), status(6, "succeeded")],
  });
  const firstAcp = makeAcp();
  const first = createBridge({
    config: configOf(stateDir, null),
    client: /** @type {any} */ (client),
    acp: () => firstAcp.acp,
  });
  const { sessionId } = /** @type {any} */ (await first.onRequest("session/new", { cwd: stateDir }));
  await first.onRequest("session/prompt", { sessionId, prompt: prompt("First") });

  const file = path.join(stateDir, "sessions", `${encodeURIComponent(sessionId)}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  delete record.budgetUsd;
  fs.writeFileSync(file, JSON.stringify(record));

  const secondAcp = makeAcp();
  const second = createBridge({
    config: configOf(stateDir, 2.5),
    client: /** @type {any} */ (client),
    acp: () => secondAcp.acp,
  });
  await second.onRequest("session/load", { sessionId, cwd: stateDir });
  const result = await second.onRequest("session/prompt", { sessionId, prompt: prompt("Follow up") });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(calls.stop, []);
  assert.equal(hasBudgetLine(secondAcp.updates), false);
});
