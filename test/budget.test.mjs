// @ts-check
// The cost budget: where it comes from, what it counts, and how the bridge stops the agent.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { budgetLine, isOverBudget } from "../src/mapping.mjs";

const AGENT = "ag_budget";
const TERMINAL = new Set(["succeeded", "failed", "stopped"]);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tempDir = () => fs.mkdtempSync(path.join(root, "t-"));

/** @param {number | null} cost */
const usage = (cost) => ({ type: "usage", input_tokens: 10, output_tokens: 1, cost_usd: cost });
/** @param {string} text */
const says = (text) => ({ type: "assistant.message", text });

/**
 * One cloud agent with the stop semantics of the real plugin: a stop ends the active run or an
 * open question, and changes nothing on a finished agent. Each run is the events it produces
 * one by one; after its last event it reaches `end`.
 * @param {{ events: any[], end?: string }[]} runs
 * @param {{ onStop?: (count: number) => "ignored" | void }} [options] "ignored": the run ends before the stop reaches it
 */
function scriptedAgent(runs, { onStop } = {}) {
  /** @type {any[]} */
  const log = [];
  /** @type {{ stop: number, message: string[], reply: string[], create: any[] }} */
  const calls = { stop: 0, message: [], reply: [], create: [] };
  let status = "queued";
  let run = -1;
  let next = 0;
  /** @param {any} event */
  const publish = (event) => log.push({ seq: log.length + 1, runId: `run-${run}`, event });
  /** @param {string} value */
  const setStatus = (value) => publish({ type: "agent.status", status: (status = value) });
  const start = () => {
    run++;
    next = 0;
    setStatus("running");
  };
  const produce = () => {
    const { events, end = "succeeded" } = runs[run];
    if (next < events.length) publish(events[next++]);
    else setStatus(end);
  };
  const view = () => ({ id: AGENT, status, branch: "cloud-agent/budget", openQuestions: status === "needs_input" ? [{ questionId: "ask-1", runId: "r", question: "Go on?" }] : [] });
  const client = {
    /** @param {any} request */
    async createAgent(request) {
      calls.create.push(request);
      start();
      return view();
    },
    getAgent: async () => view(),
    /** @param {string} id @param {string} questionId @param {string} answer */
    async reply(id, questionId, answer) {
      calls.reply.push(answer);
      start();
    },
    /** @param {string} id @param {string} text */
    async message(id, text) {
      calls.message.push(text);
      start();
    },
    async stop() {
      calls.stop++;
      if (onStop?.(calls.stop) === "ignored") return;
      if (!TERMINAL.has(status)) setStatus("stopped");
    },
    /** @param {string} id @param {number} cursor @param {AbortSignal} signal */
    async *events(id, cursor, signal) {
      for (let seq = Math.max(cursor, 0); ; seq++) {
        signal.throwIfAborted();
        if (seq === log.length) {
          if (status !== "running") return;
          produce();
        }
        yield log[seq];
      }
    },
  };
  return { client, calls, says: () => log.filter((e) => e.event.type === "assistant.message").map((e) => e.event.text) };
}

/** @param {any} client @param {{ maxCostUsd?: number, stateDir?: string }} [options] */
function startBridge(client, { maxCostUsd, stateDir = tempDir() } = {}) {
  /** @type {any[]} */
  const updates = [];
  /** @type {string[]} */
  const asked = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", maxCostUsd, defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }] },
    client,
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update),
        request: async (/** @type {string} */ method) => (asked.push(method), { action: "accept", content: { "ask-1": "yes" } }),
      }),
  });
  return {
    bridge,
    updates,
    asked,
    stateDir,
    open: async () => /** @type {string} */ (/** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId),
    /** @param {string} sessionId @param {string} text @returns {Promise<any>} */
    prompt: (sessionId, text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    /** The lines of the last update, which must be a message. */
    final: () => {
      assert.equal(updates.at(-1).sessionUpdate, "agent_message_chunk");
      return updates.at(-1).content.text.split("\n");
    },
  };
}

test("maxCostUsd stops an agent that goes over it, and the final message gives both amounts", async () => {
  const agent = scriptedAgent([{ events: [usage(1.5), usage(1), says("at the budget"), usage(0.62), says("too late")] }]);
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  const result = await t3.prompt(await t3.open(), "Do it");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 1);
  assert.deepEqual(agent.says(), ["at the budget"], "a cost equal to the budget does not stop the agent");
  assert.deepEqual(t3.final(), [`Cloud agent ${AGENT} stopped.`, "Branch: cloud-agent/budget", "PR: none", "Budget: stopped at $3.12, over the $2.50 budget."]);
});

test("there is no budget by default", async () => {
  const agent = scriptedAgent([{ events: [usage(1000)] }]);
  const t3 = startBridge(agent.client);
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "end_turn" });
  assert.equal(agent.calls.stop, 0);
  assert.ok(!t3.final().some((/** @type {string} */ line) => line.startsWith("Budget:")));
});

for (const { name, brief, stops } of [
  { name: "a lower budget in the brief wins over maxCostUsd", brief: 1, stops: 1 },
  { name: "a higher budget in the brief wins over maxCostUsd", brief: 5, stops: 0 },
]) {
  test(name, async () => {
    const agent = scriptedAgent([{ events: [usage(3)] }]);
    const t3 = startBridge(agent.client, { maxCostUsd: 2 });
    await t3.prompt(await t3.open(), `repo: a/b\nbudget: ${brief}\nbase: dev\nDo it`);
    assert.equal(agent.calls.stop, stops);
    const request = agent.calls.create[0];
    assert.deepEqual([request.repo, request.base, request.prompt], ["a/b", "dev", "Do it"], "the header lines leave the prompt");
  });
}

test("the budget covers follow-up messages, and an agent over its budget takes no more of them", async () => {
  const agent = scriptedAgent([{ events: [usage(2)] }, { events: [usage(1.12), says("too late")] }]);
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  assert.deepEqual(await t3.prompt(sessionId, "Do it"), { stopReason: "end_turn" });
  assert.deepEqual(await t3.prompt(sessionId, "More"), { stopReason: "cancelled" });
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");

  await t3.prompt(sessionId, "Even more");
  assert.deepEqual(agent.calls.message, ["More"], "no run starts on a spent budget");
  assert.match(t3.final()[0], /this message was not sent/);
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("the budget covers the run that a message starts after a user's Stop", async () => {
  const agent = scriptedAgent([{ events: [usage(2), says("stop me here"), says("unseen")] }, { events: [usage(1.12), says("too late")] }]);
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  const notify = t3.updates.push.bind(t3.updates);
  t3.updates.push = (update) => {
    if (update.content?.text.startsWith("stop me here")) t3.bridge.onNotification("session/cancel", { sessionId });
    return notify(update);
  };
  assert.deepEqual(await t3.prompt(sessionId, "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(await t3.prompt(sessionId, "Carry on"), { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 2, "the user's stop, then the budget's");
  assert.ok(!agent.says().includes("too late"));
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("a restart keeps the agent's cost and budget, whatever the config says by then", async () => {
  const agent = scriptedAgent([{ events: [usage(2)] }, { events: [usage(1.12)] }]);
  const first = startBridge(agent.client, { maxCostUsd: 2.5 });
  const sessionId = await first.open();
  await first.prompt(sessionId, "Do it");

  const second = startBridge(agent.client, { maxCostUsd: 100, stateDir: first.stateDir });
  await second.bridge.onRequest("session/load", { sessionId, cwd: first.stateDir });
  assert.deepEqual(await second.prompt(sessionId, "More"), { stopReason: "cancelled" });
  assert.equal(second.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("a restart between the cost and the stop still stops the agent", async () => {
  const agent = scriptedAgent([{ events: [usage(3.12), says("too late")] }]);
  const first = startBridge({ ...agent.client, stop: () => new Promise(() => {}) }, { maxCostUsd: 2.5 });
  const sessionId = await first.open();
  void first.prompt(sessionId, "Do it");
  const file = path.join(first.stateDir, "sessions", `${sessionId}.json`);
  while (JSON.parse(fs.readFileSync(file, "utf8")).stream.costUsd === 0) await new Promise((resolve) => setImmediate(resolve));

  const second = startBridge(agent.client, { stateDir: first.stateDir });
  await second.bridge.onRequest("session/load", { sessionId, cwd: first.stateDir });
  assert.deepEqual(await second.prompt(sessionId, "Continue where you left off."), { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 1);
  assert.deepEqual(agent.says(), []);
  assert.equal(second.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("a failed stop is retried until Backstage takes it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = scriptedAgent([{ events: [usage(3), says("too late")] }], {
    onStop: (count) => {
      if (count === 1) throw new BackstageError("POST", "/stop", 503, "restarting");
    },
  });
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  let settled = false;
  const turn = t3.prompt(await t3.open(), "Do it").finally(() => (settled = true));
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.runAll();
  }
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 2);
  assert.deepEqual(agent.says(), []);
});

test("a user's Stop while the budget stop is in flight ends the turn as cancelled", async () => {
  const agent = scriptedAgent([{ events: [usage(3)] }]);
  let stops = 0;
  const stop = () => (++stops === 1 ? new Promise(() => {}) : agent.client.stop());
  const t3 = startBridge({ ...agent.client, stop }, { maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  const turn = t3.prompt(sessionId, "Do it");
  while (stops === 0) await new Promise((resolve) => setImmediate(resolve));
  t3.bridge.onNotification("session/cancel", { sessionId });
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 1);
});

test("an agent that finishes before the stop reaches it is not reported as stopped", async () => {
  const agent = scriptedAgent([{ events: [usage(3.12)] }], { onStop: () => "ignored" });
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "end_turn" });
  assert.equal(t3.final()[0], `Cloud agent ${AGENT} succeeded.`);
  assert.equal(t3.final().at(-1), "Budget: spent $3.12, over the $2.50 budget.");
});

test("a run that ends with a question before the stop reaches it is stopped, and the question is not asked", async () => {
  const agent = scriptedAgent([{ events: [usage(3.12)], end: "needs_input" }], { onStop: (count) => (count === 1 ? "ignored" : undefined) });
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.equal(agent.calls.stop, 2);
  assert.deepEqual([t3.asked, agent.calls.reply], [[], []]);
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("the cost adds up across a question and its answer", async () => {
  const agent = scriptedAgent([{ events: [usage(2)], end: "needs_input" }, { events: [usage(null), usage(1), says("too late")] }]);
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(agent.calls.reply, ["yes"]);
  assert.deepEqual(agent.says(), []);
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.00, over the $2.50 budget.");
});

test("an invalid budget line fails the turn before an agent exists", async () => {
  for (const value of ["$2.50", "2,50", "-1", "0", "lots", "2.50 USD", ""]) {
    assert.throws(() => parseBrief(`budget: ${value}\nDo it`), /Invalid budget .* such as "budget: 2\.50"/, `"${value}"`);
  }
  const agent = scriptedAgent([{ events: [] }]);
  const t3 = startBridge(agent.client, { maxCostUsd: 2.5 });
  await assert.rejects(t3.prompt(await t3.open(), "budget: lots\nDo it"), /Invalid budget "lots"/);
  assert.equal(agent.calls.create.length, 0);
});

test("a budget line is a header only before the brief's text", () => {
  assert.deepEqual(parseBrief("Budget: 2.50 \nbranch: feat/x\nDo it\nbudget: 9"), { prompt: "Do it\nbudget: 9", budgetUsd: 2.5, branch: "feat/x" });
  assert.deepEqual(parseBrief("Do it"), { prompt: "Do it" });
});

test("loadConfig reads maxCostUsd and refuses a value that is not a positive number", () => {
  const file = path.join(tempDir(), "config.json");
  const load = (/** @type {unknown} */ maxCostUsd) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "cat_x", maxCostUsd }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(2.5), 2.5);
  assert.equal(load(undefined), undefined);
  for (const bad of ["2.50", 0, -1]) assert.throws(() => load(bad), /maxCostUsd in .* must be a number above 0/);
});

test("the amounts keep enough decimals to show that the cost is over the budget", () => {
  assert.equal(budgetLine("stopped", 2.5004, 2.5), "Budget: stopped at $2.5004, over the $2.50 budget.");
  assert.equal(budgetLine("stopped", 0.1430238, 0.005), "Budget: stopped at $0.14, over the $0.005 budget.");
  assert.equal(isOverBudget(0.1 + 0.2, 0.3), false, "a rounding error is not over the budget");
  assert.equal(budgetLine("succeeded", 2.5, 2.5), null);
});
