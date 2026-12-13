// @ts-check
// The per-agent USD budget: the real bridge and Backstage client against the fake Backstage.
// The recorded opencode stream has seven usage events, its question stream three, and the
// claude stream one, right before run.finished. `scenario: cost <usd>` sets the cost of each.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, before, test } from "node:test";

import { backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { TIER_MODELS, loadConfig, parseBrief } from "../src/config.mjs";
import { budgetLine, finalSummary } from "../src/mapping.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

const RESUME = "Continue where you left off. Your last turn was cut short.";
const FLASH_PR = "https://github.com/alaborderie/cloud-agent-runner-sandbox/pull/3";
const OPUS_PR = "https://github.com/alaborderie/cloud-agent-runner-sandbox/pull/2";
const TIMEOUT = { timeout: 20_000 };

/** @type {Awaited<ReturnType<typeof startFakeBackstage>>} */
let fake;
let root = "";
let dirs = 0;

before(async () => {
  // Slow enough for a stop to land before the stream's next usage event.
  fake = await startFakeBackstage({ paceMs: 40 });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
});
afterEach(() => {
  fake.control.stopErrors = [];
  fake.requests.length = 0;
});
after(async () => {
  await fake.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * One bridge process and its T3. A second call with the same `stateDir` is the bridge after a restart.
 * @param {{ maxCostUsd?: number | null, model?: string, stateDir?: string, stop?: () => Promise<any>, backstage?: typeof fake }} [options]
 */
function startBridge({ backstage = fake, maxCostUsd = null, model = "flash", stateDir = path.join(root, `s${++dirs}`), stop } = {}) {
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const elicitations = [];
  const config = { backstageUrl: backstage.url, token: backstage.token, stateDir, repo: "o/r", base: "main", defaultModel: model, models: TIER_MODELS, maxCostUsd };
  const client = backstageClient(config);
  const bridge = createBridge({
    config,
    client: stop ? { ...client, stop } : client,
    acp: () => /** @type {any} */ ({
      notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update),
      request: async (/** @type {string} */ method, /** @type {any} */ params) => (elicitations.push(params), { action: "accept", content: { "ask-1": "no" } }),
    }),
  });
  return {
    updates,
    elicitations,
    stateDir,
    client,
    open: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: root })).sessionId,
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    close: (/** @type {string} */ sessionId) => bridge.onRequest("session/close", { sessionId }),
    prompt: (/** @type {string} */ sessionId, /** @type {string} */ text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
  };
}

/** @param {() => boolean | Promise<boolean>} predicate */
async function until(predicate) {
  while (!(await predicate())) await new Promise((resolve) => setTimeout(resolve, 5));
}

const posts = (backstage = fake) => backstage.requests.filter((r) => r.method === "POST").map((r) => r.path.replace("/api/cloud-agents", "").replace(/ag_\d+/, "ag"));
const finalText = (/** @type {any[]} */ updates) => updates.at(-1).content.text.replace(/ag_\d+/, "ag").replace(/cloud-agent\/\d+/, "cloud-agent/n");
const costs = (/** @type {any[]} */ updates) => updates.filter((u) => u.sessionUpdate === "usage_update").map((u) => u.cost?.amount);
const agentIdOf = (/** @type {any[]} */ updates) => /** @type {string} */ (updates[0].content.text.match(/ag_\d+/)[0]);

const STOPPED_AT_3_12 = /^Cloud agent ag stopped\.\nBranch: cloud-agent\/n\nPR: none\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.\nError: /;

test("a budget line in the brief stops the agent once its cost is over it, and the final message says so", TIMEOUT, async () => {
  const t3 = startBridge();
  const result = await t3.prompt(await t3.open(), "repo: some/repo\nbudget: 2.50\nscenario: success\nscenario: cost 1.56");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(fake.requests[0].body.prompt, "scenario: success\nscenario: cost 1.56", "the budget line is not part of the prompt");
  assert.equal(fake.requests[0].body.repo, "some/repo");
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop"]);
  assert.deepEqual(costs(t3.updates), [1.56, 3.12]);
  assert.ok(t3.updates.some((u) => u.sessionUpdate === "agent_thought_chunk" && /^Stopping cloud agent ag_\d+: it is over its budget\.\n$/.test(u.content.text)));
  assert.match(finalText(t3.updates), STOPPED_AT_3_12);
});

test("maxCostUsd in the config is the budget of an agent whose brief has none", TIMEOUT, async () => {
  const t3 = startBridge({ maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "scenario: success\nscenario: cost 3.12"), { stopReason: "cancelled" });
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop"]);
  assert.match(finalText(t3.updates), STOPPED_AT_3_12);
});

test("the brief's budget wins over maxCostUsd", TIMEOUT, async () => {
  const t3 = startBridge({ maxCostUsd: 0.01, model: "opus" });
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 2.50\nscenario: success\nscenario: cost 2.50"), { stopReason: "end_turn" });
  assert.deepEqual(posts(), ["/agents"], "a cost equal to the budget is not over it");
  assert.doesNotMatch(finalText(t3.updates), /Budget/);
});

test("an agent with no budget runs to its end at any cost", TIMEOUT, async () => {
  const t3 = startBridge();
  assert.deepEqual(await t3.prompt(await t3.open(), "scenario: success\nscenario: cost 1000"), { stopReason: "end_turn" });
  assert.deepEqual(posts(), ["/agents"]);
  assert.equal(finalText(t3.updates), `Cloud agent ag succeeded.\nBranch: cloud-agent/n\nPR: ${FLASH_PR}`);
});

test("costs add up across a follow-up, and a message to an agent over its budget is not sent", TIMEOUT, async () => {
  const t3 = startBridge({ model: "opus" });
  const sessionId = await t3.open();
  assert.deepEqual(await t3.prompt(sessionId, "budget: 2.50\nscenario: success\nscenario: cost 1.56"), { stopReason: "end_turn" });
  assert.doesNotMatch(finalText(t3.updates), /Budget/);

  await t3.prompt(sessionId, "Go on");
  assert.deepEqual(posts(), ["/agents", "/agents/ag/messages", "/agents/ag/stop"]);
  assert.deepEqual(costs(t3.updates), [1.56, 3.12]);
  assert.match(finalText(t3.updates), /\nBudget: stopped at \$3\.12, over the \$2\.50 budget\./);

  const seen = t3.updates.length;
  assert.deepEqual(await t3.prompt(sessionId, "And again"), { stopReason: "cancelled" });
  assert.deepEqual(posts(), ["/agents", "/agents/ag/messages", "/agents/ag/stop"], "nothing more is sent");
  const [notSent, ...rest] = t3.updates.slice(seen);
  assert.equal(notSent.sessionUpdate, "agent_message_chunk");
  assert.equal(notSent.content.text, `This message was not sent: cloud agent ${agentIdOf(t3.updates)} is over its budget.\n\n`);
  assert.equal(rest.length, 1);
  assert.match(finalText(rest), /^Cloud agent ag stopped\.\n[^]*\nBudget: stopped at \$3\.12, over the \$2\.50 budget\./);
});

test("a restarted bridge keeps the agent's budget and cost when the config has changed", TIMEOUT, async () => {
  const first = startBridge({ maxCostUsd: 2.5 });
  const sessionId = await first.open();
  const turn = first.prompt(sessionId, "scenario: success\nscenario: cost 1.56");
  await until(() => costs(first.updates).length === 1);
  await first.close(sessionId);
  await turn;
  assert.deepEqual(posts(), ["/agents"]);

  const second = startBridge({ maxCostUsd: 100, stateDir: first.stateDir });
  await second.load(sessionId);
  assert.deepEqual(await second.prompt(sessionId, RESUME), { stopReason: "cancelled" });
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop"]);
  assert.match(finalText(second.updates), STOPPED_AT_3_12);
});

test("a session stored before budgets existed has none, whatever the config says now", TIMEOUT, async () => {
  const first = startBridge();
  const sessionId = await first.open();
  const turn = first.prompt(sessionId, "scenario: success\nscenario: cost 3.12");
  await until(() => costs(first.updates).length === 1);
  await first.close(sessionId);
  await turn;
  const file = path.join(first.stateDir, "sessions", `${sessionId}.json`);
  const { maxCostUsd, ...old } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(maxCostUsd, null);
  fs.writeFileSync(file, JSON.stringify(old));

  const second = startBridge({ maxCostUsd: 2.5, stateDir: first.stateDir });
  await second.load(sessionId);
  assert.deepEqual(await second.prompt(sessionId, RESUME), { stopReason: "end_turn" });
  assert.deepEqual(posts(), ["/agents"]);
  assert.doesNotMatch(finalText(second.updates), /Budget/);
});

/**
 * A bridge that dies after it saved the cost and before its stop reached Backstage.
 * @param {string} brief
 */
async function crashBeforeStop(brief) {
  let stopping = false;
  const first = startBridge({ stop: () => ((stopping = true), new Promise(() => {})) });
  const sessionId = await first.open();
  void first.prompt(sessionId, brief);
  await until(() => stopping);
  assert.deepEqual(posts(), ["/agents"]);
  const second = startBridge({ stateDir: first.stateDir });
  await second.load(sessionId);
  return { first, second, sessionId };
}

test("a restart between the saved cost and the stop still stops the agent", TIMEOUT, async () => {
  const { second, sessionId } = await crashBeforeStop("budget: 2.50\nscenario: success\nscenario: cost 3.12");
  assert.deepEqual(await second.prompt(sessionId, RESUME), { stopReason: "cancelled" });
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop"]);
  assert.deepEqual(costs(second.updates), [], "the stop does not wait for another usage event");
  assert.match(finalText(second.updates), STOPPED_AT_3_12);
});

for (const [title, text] of [
  ["an agent over its budget that waits for input at a restart is stopped, not asked about", RESUME],
  ["an answer to an agent over its budget is not sent, and the agent is stopped", "no"],
]) {
  test(title, TIMEOUT, async () => {
    // The question stream reports its third cost last: 3 x 1.04.
    const { first, second, sessionId } = await crashBeforeStop("budget: 2.50\nscenario: cost 1.04");
    await until(async () => (await first.client.getAgent(agentIdOf(first.updates))).status === "needs_input");
    assert.deepEqual(await second.prompt(sessionId, text), { stopReason: "cancelled" });
    assert.deepEqual(second.elicitations, []);
    assert.deepEqual([...new Set(posts())], ["/agents", "/agents/ag/stop"], "no reply and no message");
    assert.equal(second.updates.some((u) => u.content?.text.startsWith("This message was not sent")), text !== RESUME);
    assert.match(finalText(second.updates), /^Cloud agent ag stopped\.\n[^]*\nBudget: stopped at \$3\.12, over the \$2\.50 budget\./);
  });
}

test("an agent over its budget that asks after the stop was refused is stopped again, not asked about", TIMEOUT, async () => {
  fake.control.stopErrors = [409];
  const t3 = startBridge();
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 2.50\nscenario: cost 1.04"), { stopReason: "cancelled" });
  assert.deepEqual(t3.elicitations, []);
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop", "/agents/ag/stop"]);
  assert.match(finalText(t3.updates), /\nBudget: stopped at \$3\.12, over the \$2\.50 budget\./);
});

test("a stop that fails with a 500 is sent again", TIMEOUT, async (t) => {
  // The run must outlast the 1 s pause before the retry.
  const slow = await startFakeBackstage({ paceMs: 120 });
  t.after(slow.close);
  slow.control.stopErrors = [500];
  const t3 = startBridge({ backstage: slow });
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 2.50\nscenario: success\nscenario: cost 3.12"), { stopReason: "cancelled" });
  assert.deepEqual(posts(slow), ["/agents", "/agents/ag/stop", "/agents/ag/stop"]);
  assert.match(finalText(t3.updates), /^Cloud agent ag stopped\.\n[^]*\nBudget: stopped at \$\d+\.\d\d, over the \$2\.50 budget\./);
});

test("a stop refused because the run just succeeded leaves its result, with the budget line", TIMEOUT, async () => {
  fake.control.stopErrors = [409, 409, 409];
  const t3 = startBridge({ model: "opus" });
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 2.50\nscenario: success\nscenario: cost 3.12"), { stopReason: "end_turn" });
  assert.deepEqual([...new Set(posts())], ["/agents", "/agents/ag/stop"]);
  assert.equal(finalText(t3.updates), `Cloud agent ag succeeded.\nBranch: cloud-agent/n\nPR: ${OPUS_PR}\nBudget: stopped at $3.12, over the $2.50 budget.`);
});

test("a stop refused while the run goes on is sent again at the next event", TIMEOUT, async () => {
  fake.control.stopErrors = [429];
  const t3 = startBridge();
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 2.50\nscenario: success\nscenario: cost 3.12"), { stopReason: "cancelled" });
  assert.deepEqual(posts(), ["/agents", "/agents/ag/stop", "/agents/ag/stop"]);
  assert.match(finalText(t3.updates), STOPPED_AT_3_12);
});

for (const line of ["budget: 2.50 USD", "budget: $2.50", "budget: abc", "budget: 2,50", "budget: 0", "budget: -1", "budget: Infinity", "budget:"]) {
  test(`the brief line "${line}" fails the prompt and creates no agent`, async () => {
    const t3 = startBridge({ maxCostUsd: 5 });
    await assert.rejects(Promise.resolve(t3.prompt(await t3.open(), `base: dev\n${line}\nDo it`)), {
      message: `Invalid budget in the brief's line "${line}": it must be a number of USD above 0, such as 2.50`,
    });
    assert.deepEqual(fake.requests, []);
  });
}

test("parseBrief reads a budget line among the other header lines only", () => {
  assert.deepEqual(parseBrief("repo: o/r\r\nBudget:  2.50 \r\nbranch: x\r\nDo it"), { repo: "o/r", maxCostUsd: 2.5, branch: "x", prompt: "Do it" });
  assert.deepEqual(parseBrief("Do it\nbudget: 2.50"), { prompt: "Do it\nbudget: 2.50" });
});

test("loadConfig takes maxCostUsd as a number above 0 and has no budget by default", () => {
  const file = path.join(root, "config.json");
  const load = (/** @type {unknown} */ maxCostUsd) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "cat_x", maxCostUsd }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(undefined), null);
  assert.equal(load(2.5), 2.5);
  for (const bad of ["2.50", 0, -1, true]) {
    assert.throws(() => load(bad), { message: `Invalid budget in ${file} (maxCostUsd ${JSON.stringify(bad)}): it must be a number of USD above 0, such as 2.50` });
  }
});

test("budgetLine shows two decimals, and more only when two would misstate the amounts", () => {
  assert.equal(budgetLine(3.12, 2.5), "Budget: stopped at $3.12, over the $2.50 budget.");
  assert.equal(budgetLine(3.1249, 2.5), "Budget: stopped at $3.12, over the $2.50 budget.");
  assert.equal(budgetLine(2.504, 2.5), "Budget: stopped at $2.504, over the $2.500 budget.");
  assert.equal(budgetLine(3, 0.125), "Budget: stopped at $3.000, over the $0.125 budget.");
  assert.equal(budgetLine(2.500001, 2.5), "Budget: stopped at $2.500001, over the $2.500000 budget.");
  assert.equal(budgetLine(0.1 + 0.1 + 0.1, 0.3), null);
  assert.equal(budgetLine(2.5, 2.5), null);
  assert.equal(budgetLine(2.49, 2.5), null);
  assert.equal(budgetLine(1000, null), null);
});

test("the final message has the budget line between the PR and the error", () => {
  const summary = finalSummary({ id: "ag_1", status: "stopped", branch: "b" }, null, "stopped by the user", "Budget: x.");
  assert.equal(summary.content.text, "Cloud agent ag_1 stopped.\nBranch: b\nPR: none\nBudget: x.\nError: stopped by the user");
});
