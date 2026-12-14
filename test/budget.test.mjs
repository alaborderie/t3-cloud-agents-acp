// @ts-check
// The cost budget: an agent that goes over it is stopped, for its whole life. Runs the bridge and
// the real Backstage client against the fake, where each usage event of a "scenario: costly" brief
// costs $1.04 and a whole opencode run costs $7.28.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";

import { backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { budgetLine } from "../src/mapping.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

/** @type {Awaited<ReturnType<typeof startFakeBackstage>>} */
let fake;
let tmp = "";
before(async () => {
  fake = await startFakeBackstage({ paceMs: 5 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
});
after(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** @param {{ maxCostUsd?: number, client?: object }} [options] `client` overrides methods of the real client */
function open({ maxCostUsd, client = {} } = {}) {
  /** @type {any[]} */
  const updates = [];
  /** @type {string[]} */
  const asked = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir: tmp, repo: "o/r", base: "main", maxCostUsd, defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }] },
    client: { ...backstageClient({ backstageUrl: fake.url, token: fake.token }), ...client },
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ _method, /** @type {any} */ params) => updates.push(params.update),
        request: async (/** @type {string} */ method) => (asked.push(method), { action: "cancel" }),
      }),
  });
  return {
    bridge,
    updates,
    asked,
    newSession: async () => /** @type {string} */ (/** @type {any} */ (await bridge.onRequest("session/new", { cwd: tmp })).sessionId),
    /** @param {string} sessionId @param {string} text @returns {Promise<any>} */
    prompt: (sessionId, text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    last: () => /** @type {string} */ (updates.at(-1)?.content?.text),
    /** The POSTs that reached the session's agent. */
    posts: () => {
      const id = updates.map((u) => u.content?.text?.match(/Cloud agent (ag_\d+)/)?.[1]).find(Boolean);
      return fake.requests.filter((r) => r.method === "POST" && r.path.includes(`/agents/${id}/`)).map((r) => r.path.split("/").at(-1));
    },
  };
}

test("the brief's budget wins over the config, stops the agent, and stays out of the prompt", async () => {
  const t3 = open({ maxCostUsd: 100 });
  const result = await t3.prompt(await t3.newSession(), "repo: o/r\nbudget: 2.50\nscenario: success, scenario: costly\nBrief wins");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.match(t3.last(), /^Cloud agent ag_\d+ stopped\.\n[^]*\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
  assert.deepEqual(t3.posts(), ["stop"]);
  assert.ok(fake.requests.some((r) => r.body?.prompt === "scenario: success, scenario: costly\nBrief wins"));
});

test("the config's budget covers follow-ups across a restart, and an agent over it takes no message", async () => {
  const first = open({ maxCostUsd: 8 });
  const sessionId = await first.newSession();
  assert.deepEqual(await first.prompt(sessionId, "scenario: success, scenario: costly\nConfig"), { stopReason: "end_turn" });
  assert.doesNotMatch(first.last(), /Budget/, "$7.28 is under the budget");

  const second = open({ maxCostUsd: 100 });
  await second.bridge.onRequest("session/load", { sessionId });
  assert.deepEqual(await second.prompt(sessionId, "More"), { stopReason: "cancelled" });
  assert.match(second.last(), /\nBudget: stopped at \$8\.32, over the \$8\.00 budget\.$/);
  assert.deepEqual(second.posts(), ["messages", "stop"]);

  assert.deepEqual(await second.prompt(sessionId, "Even more"), { stopReason: "cancelled" });
  assert.match(second.last(), /\nBudget: stopped at \$8\.32, over the \$8\.00 budget\.$/);
  assert.deepEqual(second.posts(), ["messages", "stop"], "the message did not start a run");
});

test("the budget still holds for a follow-up after the user's Stop", async () => {
  const t3 = open({ maxCostUsd: 2.5 });
  const sessionId = await t3.newSession();
  const turn = t3.prompt(sessionId, "scenario: success, scenario: costly\nStop me");
  while (!t3.updates.some((u) => u.sessionUpdate === "tool_call")) await new Promise((resolve) => setTimeout(resolve, 2));
  t3.bridge.onNotification("session/cancel", { sessionId });
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  while (!t3.posts().includes("stop")) await new Promise((resolve) => setTimeout(resolve, 2));

  await t3.prompt(sessionId, "Go on");
  assert.match(t3.last(), / stopped\.\n[^]*\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
  assert.deepEqual(t3.posts(), ["stop", "messages", "stop"]);
});

test("a stop for the budget that fails is sent again", async () => {
  const real = backstageClient({ backstageUrl: fake.url, token: fake.token });
  let stops = 0;
  const t3 = open({
    maxCostUsd: 0.5,
    client: { stop: async (/** @type {string} */ id) => (++stops === 1 ? Promise.reject(new TypeError("fetch failed")) : real.stop(id)) },
  });
  await t3.prompt(await t3.newSession(), "scenario: costly\nAsk, with a failing stop");
  assert.ok(stops >= 2, `${stops} stops`);
  assert.match(t3.last(), / stopped\.\n[^]*\nBudget: stopped at \$\d\.\d\d, over the \$0\.50 budget\.$/);
});

test("a run over its budget that ends with a question is stopped without asking it", async () => {
  // The run asks before the first stop reaches it, so the agent waits for input after that stop.
  const events = [
    { type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: 3.12 },
    { type: "agent.status", status: "needs_input" },
    { type: "agent.status", status: "stopped" },
  ];
  let stops = 0;
  const t3 = open({
    maxCostUsd: 2.5,
    client: {
      createAgent: async () => ({ id: "ag_1", status: "queued" }),
      getAgent: async () => ({ id: "ag_1", status: stops < 2 ? "needs_input" : "stopped", openQuestions: [{ questionId: "q", runId: "r", question: "Go on?" }] }),
      stop: async () => void stops++,
      events: async function* () {
        for (const [index, event] of events.entries()) if (index < 2 || stops === 2) yield { seq: index + 1, runId: "r", event };
      },
    },
  });
  assert.deepEqual(await t3.prompt(await t3.newSession(), "Race"), { stopReason: "cancelled" });
  assert.deepEqual([stops, t3.asked], [2, []]);
});

test("the budget line shows cents, and more decimals only when cents would mislead", () => {
  assert.equal(budgetLine(3.12, 2.5), "Budget: stopped at $3.12, over the $2.50 budget.");
  assert.equal(budgetLine(0.1430238, 0.1), "Budget: stopped at $0.14, over the $0.10 budget.");
  assert.equal(budgetLine(2.501, 2.5), "Budget: stopped at $2.501, over the $2.500 budget.");
  assert.equal(budgetLine(0.02, 0.005), "Budget: stopped at $0.020, over the $0.005 budget.");
  assert.equal(budgetLine(0.1 + 0.2, 0.3), null, "exactly on the budget is not over it");
  assert.equal(budgetLine(1000, null), null);
});

test("an amount the bridge cannot read is an error, never an agent without a budget", () => {
  assert.equal(parseBrief("budget: 2.50\nDo it").budgetUsd, 2.5);
  for (const bad of ["$2.50", "2,50", "2.50 USD", "0", "-1", "none"]) assert.throws(() => parseBrief(`budget: ${bad}\nDo it`), /write the budget as a number/, bad);
  assert.deepEqual(parseBrief("Budget: rework the page"), { prompt: "Budget: rework the page" }, "a sentence is not a header");

  const file = path.join(tmp, "config.json");
  const load = (/** @type {object} */ fields) => (fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "t", ...fields })), loadConfig(["--config", file], {}));
  assert.equal(load({ maxCostUsd: 5 }).maxCostUsd, 5);
  assert.equal(load({}).maxCostUsd, undefined);
  for (const bad of ["5", 0, -1, null]) assert.throws(() => load({ maxCostUsd: bad }), /maxCostUsd .* must be a number of USD above 0/);
});
