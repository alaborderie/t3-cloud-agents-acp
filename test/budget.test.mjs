// @ts-check
// The cost budget: where it comes from, and the stop and final message when the cost goes over it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { budgetLine, isOverBudget } from "../src/mapping.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

/** @param {import("node:test").TestContext} t @param {Record<string, unknown>} fields */
function configWith(t, fields) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://127.0.0.1:1", token: "cat_fake", repo: "o/r", defaultModel: "opus", stateDir: dir, ...fields }));
  return loadConfig(["--config", file], {});
}

/** One bridge process with a T3 that records updates. @param {import("../src/config.mjs").Config} config @param {any} client */
function startBridge(config, client) {
  /** @type {string[]} */
  const messages = [];
  /** @type {string[]} */
  const asked = [];
  const acp = {
    notify(/** @type {string} */ _method, /** @type {any} */ { update }) {
      if (update.sessionUpdate === "agent_message_chunk") messages.push(update.content.text);
    },
    request: async (/** @type {string} */ method) => (asked.push(method), { action: "cancel" }),
  };
  const bridge = createBridge({ config, client, acp: () => /** @type {any} */ (acp) });
  return {
    messages,
    asked,
    open: async () => /** @type {string} */ ((/** @type {any} */ (await bridge.onRequest("session/new", { cwd: config.stateDir }))).sessionId),
    cancel: (/** @type {string} */ sessionId) => bridge.onNotification("session/cancel", { sessionId }),
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    send: (/** @type {string} */ sessionId, /** @type {string} */ text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
  };
}

/**
 * A Backstage with one agent whose events the test scripts. Like the plugin, a stop changes nothing on a terminal agent.
 * @param {{ onStop?: (agent: { status: string, publish: (event: any) => void }, count: number) => void }} [options]
 */
function scriptedBackstage({ onStop = (agent) => agent.publish({ type: "agent.status", status: "stopped" }) } = {}) {
  /** @type {any[]} */
  const log = [];
  let wake = () => {};
  const agent = {
    status: "running",
    publish(/** @type {any} */ event) {
      log.push({ seq: log.length + 1, runId: "run-1", event });
      if (event.type === "agent.status") agent.status = event.status;
      wake();
    },
  };
  const terminal = () => ["succeeded", "failed", "stopped"].includes(agent.status);
  const view = () => ({ id: "ag_1", status: agent.status, openQuestions: agent.status === "needs_input" ? [{ questionId: "q", runId: "run-1", question: "Which?" }] : [] });
  let stops = 0;
  return {
    agent,
    stops: () => stops,
    client: {
      createAgent: async () => view(),
      getAgent: async () => view(),
      stop: async () => {
        stops++;
        if (!terminal()) onStop(agent, stops);
      },
      async *events(/** @type {string} */ _id, /** @type {number} */ after) {
        for (let next = Math.max(after, 0); ; next++) {
          while (next >= log.length) {
            if (terminal()) return;
            await new Promise((resolve) => (wake = () => resolve(undefined)));
          }
          yield log[next];
        }
      },
    },
  };
}

const usage = (/** @type {number} */ cost_usd) => ({ type: "usage", input_tokens: 1, output_tokens: 1, cost_usd });

test("the brief's budget wins over maxCostUsd, covers follow-ups, and takes no message once spent", async (t) => {
  // One run of the recorded claude stream costs $0.1430238.
  const fake = await startFakeBackstage({ paceMs: 40 });
  t.after(fake.close);
  const config = configWith(t, { backstageUrl: fake.url, maxCostUsd: 0.1 });
  const bridge = startBridge(config, backstageClient(config));
  const posts = () => fake.requests.filter((r) => r.method === "POST").map((r) => r.path.split("/").at(-1));
  const sessionId = await bridge.open();

  assert.deepEqual(await bridge.send(sessionId, "budget: 0.20\nrepo: some/one\nscenario: success"), { stopReason: "end_turn" });
  assert.equal(fake.requests[0].body.prompt, "scenario: success");
  assert.equal(fake.requests[0].body.repo, "some/one");
  assert.doesNotMatch(bridge.messages.join(""), /Budget:/);

  assert.deepEqual(await bridge.send(sessionId, "More"), { stopReason: "cancelled" });
  assert.match(bridge.messages.at(-1) ?? "", /^Cloud agent ag_0001 stopped\.[^]*\nBudget: stopped at \$0\.29, over the \$0\.20 budget\.$/);
  assert.deepEqual(posts(), ["agents", "messages", "stop"]);

  await bridge.send(sessionId, "Even more");
  assert.match(bridge.messages.at(-1) ?? "", /^Message not sent: [^]*\nBudget: stopped at \$0\.29, over the \$0\.20 budget\.$/);
  assert.deepEqual(posts(), ["agents", "messages", "stop"]);

  const other = await bridge.open();
  assert.deepEqual(await bridge.send(other, "scenario: success"), { stopReason: "cancelled" });
  assert.match(bridge.messages.at(-1) ?? "", /\nBudget: stopped at \$0\.14, over the \$0\.10 budget\.$/, "maxCostUsd applies without a budget line");
});

test("a follow-up after a user's Stop is followed to its end, so its budget still applies", async (t) => {
  const fake = await startFakeBackstage({ paceMs: 40 });
  t.after(fake.close);
  const config = configWith(t, { backstageUrl: fake.url, maxCostUsd: 0.1 });
  const bridge = startBridge(config, backstageClient(config));
  const until = async (/** @type {string} */ suffix) => {
    while (!fake.requests.some((r) => r.path.endsWith(suffix))) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const sessionId = await bridge.open();
  const turn = bridge.send(sessionId, "scenario: success");
  await until("/events");
  bridge.cancel(sessionId);
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  await until("/stop");

  assert.deepEqual(await bridge.send(sessionId, "More"), { stopReason: "cancelled" });
  assert.match(bridge.messages.at(-1) ?? "", /^Cloud agent ag_0001 stopped\.[^]*\nBudget: stopped at \$0\.14, over the \$0\.10 budget\.$/);
});

test("no budget by default, and a cost equal to the budget does not stop the agent", async (t) => {
  for (const [fields, costs] of /** @type {[object, number[]][]} */ ([[{}, [500]], [{ maxCostUsd: 0.3 }, [0.1, 0.2]]])) {
    const backstage = scriptedBackstage();
    const bridge = startBridge(configWith(t, { ...fields }), backstage.client);
    for (const cost of costs) backstage.agent.publish(usage(cost));
    backstage.agent.publish({ type: "agent.status", status: "succeeded" });
    assert.deepEqual(await bridge.send(await bridge.open(), "Go"), { stopReason: "end_turn" });
    assert.equal(backstage.stops(), 0);
    assert.doesNotMatch(bridge.messages.join(""), /Budget:/);
  }
});

test("a failed budget stop is retried, and only the first success counts", async (t) => {
  const backstage = scriptedBackstage({
    onStop(agent, count) {
      if (count === 1) throw new TypeError("fetch failed");
      agent.publish(usage(0.5));
      agent.publish({ type: "agent.status", status: "stopped" });
    },
  });
  const bridge = startBridge(configWith(t, { maxCostUsd: 2.5 }), backstage.client);
  backstage.agent.publish(usage(2.62));
  assert.deepEqual(await bridge.send(await bridge.open(), "Go"), { stopReason: "cancelled" });
  assert.equal(backstage.stops(), 2);
  assert.match(bridge.messages.at(-1) ?? "", /\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
});

test("the budget survives a T3 restart, also when the restart cut off the stop", async (t) => {
  let down = true;
  const backstage = scriptedBackstage({
    onStop(agent) {
      if (down) throw new TypeError("fetch failed");
      agent.publish({ type: "agent.status", status: "stopped" });
    },
  });
  const config = configWith(t, {});
  const first = startBridge(config, backstage.client);
  const sessionId = await first.open();
  backstage.agent.publish(usage(3.12));
  void first.send(sessionId, "budget: 2.50\nGo").catch(() => {});
  while (backstage.stops() === 0) await new Promise((resolve) => setImmediate(resolve));

  down = false;
  const second = startBridge(config, backstage.client);
  await second.load(sessionId);
  assert.deepEqual(await second.send(sessionId, "Continue where you left off."), { stopReason: "cancelled" });
  assert.match(second.messages.at(-1) ?? "", /\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
});

test("a run that ends with a question despite the budget stop is stopped again, not asked", { timeout: 5_000 }, async (t) => {
  const backstage = scriptedBackstage({
    onStop: (agent, count) => agent.publish({ type: "agent.status", status: count === 1 ? "needs_input" : "stopped" }),
  });
  const bridge = startBridge(configWith(t, { maxCostUsd: 2.5 }), backstage.client);
  backstage.agent.publish(usage(3.12));
  assert.deepEqual(await bridge.send(await bridge.open(), "Go"), { stopReason: "cancelled" });
  assert.equal(backstage.stops(), 2);
  assert.deepEqual(bridge.asked, []);
  assert.match(bridge.messages.at(-1) ?? "", /\nBudget: stopped at \$3\.12/);
});

test("an agent that finished before the budget stop reached it is not reported as stopped", async (t) => {
  const backstage = scriptedBackstage();
  const bridge = startBridge(configWith(t, { maxCostUsd: 2.5 }), backstage.client);
  backstage.agent.publish(usage(3.12));
  backstage.agent.publish({ type: "agent.status", status: "succeeded" });
  const sessionId = await bridge.open();
  assert.deepEqual(await bridge.send(sessionId, "Go"), { stopReason: "end_turn" });
  assert.match(bridge.messages.at(-1) ?? "", /^Cloud agent ag_1 succeeded\.[^]*\nBudget: spent \$3\.12, over the \$2\.50 budget\.$/);
  await bridge.send(sessionId, "More");
  assert.match(bridge.messages.at(-1) ?? "", /^Message not sent: [^]*\nBudget: spent \$3\.12, over the \$2\.50 budget\.$/);
});

test("a budget that is not a positive number is refused", (t) => {
  for (const maxCostUsd of [0, -1, "2.50", true]) assert.throws(() => configWith(t, { maxCostUsd }), /Bad maxCostUsd/);
  for (const value of ["0", "-1", "2,50", "$2.50", "Infinity"]) assert.throws(() => parseBrief(`budget: ${value}\nGo`), /Bad budget/);
  assert.deepEqual(parseBrief("Budget: plan the launch\nGo"), { prompt: "Budget: plan the launch\nGo" }, "prose is not a header");
});

test("the budget line shows more decimals when two would misstate the amounts", () => {
  assert.equal(budgetLine(3.1249, 2.5, "stopped"), "Budget: stopped at $3.12, over the $2.50 budget.");
  assert.equal(budgetLine(2.504, 2.5, "stopped"), "Budget: stopped at $2.504, over the $2.500 budget.");
  assert.equal(budgetLine(0.02, 0.005, "stopped"), "Budget: stopped at $0.020, over the $0.005 budget.");
  assert.equal(isOverBudget(0.1 + 0.2, 0.3), false);
});
