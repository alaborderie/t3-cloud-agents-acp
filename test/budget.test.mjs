// @ts-check
// The cost budget: where it comes from, that going over it stops the cloud agent, and what
// the thread then says. `scenario: costly` makes each usage event of the fake cost $0.50.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";

import { BackstageError, backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { overBudgetText } from "../src/mapping.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

/** @type {Awaited<ReturnType<typeof startFakeBackstage>>} */
let fake;
let tmp = "";

before(async () => {
  fake = await startFakeBackstage({ paceMs: 20 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
});
after(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** @param {Record<string, unknown>} fields */
function configWith(fields) {
  const file = path.join(fs.mkdtempSync(path.join(tmp, "config-")), "config.json");
  fs.writeFileSync(file, JSON.stringify({ backstageUrl: fake.url, token: fake.token, repo: "o/r", stateDir: path.dirname(file), ...fields }));
  return loadConfig(["--config", file], {});
}

/** @param {import("../src/config.mjs").Config} config @param {any} [client] */
function startBridge(config, client = backstageClient(config)) {
  /** @type {any[]} */
  const updates = [];
  /** @type {string[]} */
  const asked = [];
  const acp = {
    notify: (/** @type {string} */ _method, /** @type {any} */ params) => updates.push(params.update),
    request: async (/** @type {string} */ method) => (asked.push(method), { action: "cancel" }),
  };
  const bridge = createBridge({ config, client, acp: () => /** @type {any} */ (acp) });
  return {
    asked,
    updates,
    cancel: (/** @type {string} */ sessionId) => bridge.onNotification("session/cancel", { sessionId }),
    open: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: tmp })).sessionId,
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    /** The turn's result, and the text of its last message. @param {string} sessionId @param {string} text */
    async prompt(sessionId, text) {
      const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      return { result, final: /** @type {string} */ (updates.at(-1).content.text), updates };
    },
  };
}

/** @param {string} final */
const postsTo = (final) => {
  const id = final.match(/ag_\d+/)?.[0];
  return fake.requests.filter((r) => r.method === "POST" && r.path.includes(`/agents/${id}/`)).map((r) => r.path.split("/").at(-1));
};

test("the brief's budget wins over maxCostUsd, and going over it stops the agent", async () => {
  const bridge = startBridge(configWith({ maxCostUsd: 100 }));
  const { result, final } = await bridge.prompt(await bridge.open(), "budget: 1.20\nscenario: success\nscenario: costly\nBrief budget");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.match(final, /^Cloud agent ag_\d+ stopped\./);
  assert.equal(final.split("\n").at(-1), "Budget: stopped at $1.50, over the $1.20 budget.");
  assert.deepEqual(postsTo(final), ["stop"]);
  const create = fake.requests.find((r) => r.body?.prompt?.endsWith("Brief budget"));
  assert.equal(create?.body.prompt, "scenario: success\nscenario: costly\nBrief budget", "the budget line is not part of the prompt");
});

test("there is no budget by default", async () => {
  const bridge = startBridge(configWith({}));
  const { result, final } = await bridge.prompt(await bridge.open(), "scenario: success\nscenario: costly\nNo budget");
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.doesNotMatch(final, /Budget/);
  assert.deepEqual(postsTo(final), []);
});

test("maxCostUsd covers the follow-up runs, also after a restart, and a spent budget starts no new run", async () => {
  const first = startBridge(configWith({ maxCostUsd: 3.5 }));
  const sessionId = await first.open();
  const run = await first.prompt(sessionId, "scenario: success\nscenario: costly\nConfig budget");
  assert.deepEqual(run.result, { stopReason: "end_turn" }, "a cost equal to the budget is not over it");
  assert.doesNotMatch(run.final, /Budget/);

  // T3 restarts, and the config has another budget by then: the agent keeps its own.
  const stateDir = fs.readdirSync(tmp).map((d) => path.join(tmp, d)).find((d) => fs.existsSync(path.join(d, "sessions", `${sessionId}.json`)));
  const second = startBridge(configWith({ maxCostUsd: 100, stateDir }));
  await second.load(sessionId);
  const followUp = await second.prompt(sessionId, "More");
  assert.deepEqual(followUp.result, { stopReason: "cancelled" });
  assert.match(followUp.final, /\nBudget: stopped at \$4\.00, over the \$3\.50 budget\.$/);
  assert.deepEqual(postsTo(followUp.final), ["messages", "stop"]);

  const refused = await second.prompt(sessionId, "Even more");
  assert.match(refused.updates.at(-2).content.text, /over its budget, so this message was not sent/);
  assert.match(refused.final, /\nBudget: stopped at \$4\.00, over the \$3\.50 budget\.$/);
  assert.deepEqual(postsTo(refused.final), ["messages", "stop"], "nothing more is sent to the agent");
});

test("a follow-up after Stop is followed to its end, so the budget still stops it", async () => {
  const bridge = startBridge(configWith({ maxCostUsd: 1.2 }));
  const sessionId = await bridge.open();
  const turn = bridge.prompt(sessionId, "scenario: success\nscenario: costly\nStop me");
  while (!bridge.updates.some((u) => u.sessionUpdate === "tool_call")) await new Promise((resolve) => setTimeout(resolve, 5));
  bridge.cancel(sessionId);
  assert.deepEqual((await turn).result, { stopReason: "cancelled" });
  const [stopped] = await (await fetch(`${fake.url}/api/cloud-agents/agents`, { headers: { authorization: `Bearer ${fake.token}` } })).json();
  while ((await backstageClient({ backstageUrl: fake.url, token: fake.token }).getAgent(stopped.id)).status !== "stopped");
  const { result, final } = await bridge.prompt(sessionId, "Go on");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.match(final, /^Cloud agent ag_\d+ stopped\.[^]*\nBudget: stopped at \$1\.50, over the \$1\.20 budget\.$/);
  assert.deepEqual(postsTo(final), ["stop", "messages", "stop"]);
});

test("over budget, a failed stop is retried and a question is not asked", async () => {
  let status = "running";
  let stops = 0;
  const events = [
    { type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: 3.12 },
    { type: "agent.status", status: "needs_input" },
    { type: "agent.status", status: "stopped" },
  ].map((event, index) => ({ seq: index + 1, runId: "run-1", event }));
  const client = {
    createAgent: async () => ({ id: "ag_1", status }),
    getAgent: async () => ({ id: "ag_1", status, openQuestions: [{ questionId: "ask-1", runId: "run-1", question: "Go on?" }] }),
    stop: async () => {
      if (++stops === 1) throw new BackstageError("POST", "/agents/ag_1/stop", 503, "upstream reset");
      status = "stopped";
    },
    async *events(/** @type {string} */ _id, /** @type {number} */ after) {
      yield* events.filter((e) => e.seq > after);
    },
  };
  const bridge = startBridge(configWith({}), client);
  const { result, final } = await bridge.prompt(await bridge.open(), "budget: 2.50\nAsk me");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(stops, 2);
  assert.deepEqual(bridge.asked, []);
  assert.equal(final, "Cloud agent ag_1 stopped.\nPR: none\nBudget: stopped at $3.12, over the $2.50 budget.");
});

test("a budget that is not an amount fails before an agent starts", async () => {
  for (const line of ["budget:", "budget: $2.50", "budget: 2,50", "budget: 2.50 USD", "budget: 0", "budget: -1", "budget: none"]) {
    assert.throws(() => parseBrief(`${line}\nDo it`), /is not an amount/, line);
  }
  assert.deepEqual(parseBrief("repo: o/r\nBudget: 2.50\nbase: dev\nDo it"), { repo: "o/r", budget: 2.5, base: "dev", prompt: "Do it" });
  assert.deepEqual(parseBrief("Budget: rework the page"), { prompt: "Budget: rework the page" }, "a sentence is not a header line");
  for (const maxCostUsd of ["2.50", 0, -1]) assert.throws(() => configWith({ maxCostUsd }), /maxCostUsd .* must be a number/);
});

test("the amounts never read as equal, and float noise is not over the budget", () => {
  assert.equal(overBudgetText(0.1 + 0.2, 0.3), null);
  assert.equal(overBudgetText(2.504, 2.5), "$2.504, over the $2.50 budget");
  assert.equal(overBudgetText(0.1430238, 0.125), "$0.14, over the $0.125 budget");
});
