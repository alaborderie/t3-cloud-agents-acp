// @ts-check
// The cost budget: where it comes from, when it stops the cloud agent, and what the thread says.
// The bridge runs in this process with the real Backstage client, against the fake Backstage.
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
let files = 0;

before(async () => {
  fake = await startFakeBackstage({ paceMs: 5 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
});
after(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Loads a config.json with these fields. @param {Record<string, unknown>} [fields] */
function config(fields = {}) {
  const file = path.join(tmp, `config-${++files}.json`);
  fs.writeFileSync(file, JSON.stringify({ backstageUrl: fake.url, token: fake.token, repo: "o/r", stateDir: path.join(tmp, "state"), ...fields }));
  return loadConfig(["--config", file], {});
}

/**
 * One bridge process. Bridges share the state folder, so a second one is a T3 restart.
 * @param {Record<string, unknown>} [fields] @param {(client: ReturnType<typeof backstageClient>) => Partial<ReturnType<typeof backstageClient>>} [wrap]
 */
function start(fields, wrap) {
  const loaded = config(fields);
  const real = backstageClient(loaded);
  /** @type {any[]} */
  const updates = [];
  let elicitations = 0;
  const acp = {
    /** @param {string} method @param {any} params */
    notify: (method, params) => void updates.push(params.update),
    request: async () => (elicitations++, { action: "accept", content: { "ask-1": "no" } }),
  };
  const bridge = createBridge({ config: loaded, client: { ...real, ...wrap?.(real) }, acp: () => /** @type {any} */ (acp) });
  return {
    bridge,
    updates,
    elicitations: () => elicitations,
    open: async () => /** @type {string} */ (/** @type {any} */ (await bridge.onRequest("session/new", { cwd: tmp })).sessionId),
    /** @param {string} sessionId @param {string} text */
    prompt: (sessionId, text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    lastMessage: () => /** @type {string} */ (updates.findLast((u) => u.sessionUpdate === "agent_message_chunk").content.text),
    agentId: () => /** @type {string} */ (updates.map((u) => u.content?.text?.match(/Cloud agent (ag_\d+) created/)?.[1]).find(Boolean)),
  };
}

/** The POST requests of one agent, such as ["stop"]. @param {string} agentId */
const posts = (agentId) =>
  fake.requests.filter((r) => r.method === "POST" && r.path.includes(`/agents/${agentId}/`)).map((r) => r.path.split("/").at(-1));

/** @param {() => boolean} predicate */
async function until(predicate) {
  while (!predicate()) await new Promise((resolve) => setTimeout(resolve, 5));
}

// The opencode stream has 7 usage events, so a run at $0.52 each costs $3.64.

test("maxCostUsd stops the agent once its running cost goes over, and the final message gives both amounts", async () => {
  const t3 = start({ maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  const result = await t3.prompt(sessionId, "scenario: success, scenario: cost 0.52\nWrite hello");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(posts(t3.agentId()), ["stop"]);
  const lines = t3.lastMessage().split("\n");
  assert.match(lines[0], /^Cloud agent ag_\d+ stopped\.$/);
  assert.equal(lines[3], "Budget: stopped at $2.60, over the $2.50 budget.");
});

test("without a budget no cost stops the agent", async () => {
  const t3 = start();
  const sessionId = await t3.open();
  assert.deepEqual(await t3.prompt(sessionId, "scenario: success, scenario: cost 100\nWrite hello"), { stopReason: "end_turn" });
  assert.deepEqual(posts(t3.agentId()), []);
  assert.doesNotMatch(t3.lastMessage(), /Budget/);
});

test("the brief's budget wins over maxCostUsd, lower or higher, and leaves the prompt", async () => {
  const low = start({ maxCostUsd: 100 });
  await low.prompt(await low.open(), "repo: o/other\nbudget: 1\nbase: dev\nscenario: success, scenario: cost 0.6\nLower");
  assert.match(low.lastMessage(), /\nBudget: stopped at \$1\.20, over the \$1\.00 budget\./);
  const create = fake.requests.find((r) => r.body?.prompt?.endsWith("\nLower"));
  assert.equal(create?.body.prompt, "scenario: success, scenario: cost 0.6\nLower");
  assert.equal(create?.body.repo, "o/other");
  assert.equal(create?.body.base, "dev");

  const high = start({ maxCostUsd: 1 });
  assert.deepEqual(await high.prompt(await high.open(), "budget: 100\nscenario: success, scenario: cost 0.6\nHigher"), { stopReason: "end_turn" });
  assert.deepEqual(posts(high.agentId()), []);
});

test("a budget covers one agent only: the next session starts from zero", async () => {
  const t3 = start({ maxCostUsd: 4 });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await t3.prompt(await t3.open(), "scenario: success, scenario: cost 0.52\nOne run costs $3.64"), { stopReason: "end_turn" });
  }
});

test("a follow-up run adds to the same budget, and a message over the budget is not sent", async () => {
  const t3 = start({ maxCostUsd: 4 });
  const sessionId = await t3.open();
  assert.deepEqual(await t3.prompt(sessionId, "scenario: success, scenario: cost 0.52\nFirst run"), { stopReason: "end_turn" });
  assert.deepEqual(await t3.prompt(sessionId, "Second run"), { stopReason: "cancelled" });
  assert.deepEqual(posts(t3.agentId()), ["messages", "stop"]);
  const line = /\nBudget: stopped at \$4\.16, over the \$4\.00 budget\./;
  assert.match(t3.lastMessage(), line);

  const seen = t3.updates.length;
  await t3.prompt(sessionId, "budget: 100\nThird run");
  assert.deepEqual(posts(t3.agentId()), ["messages", "stop"], "no run starts and no second stop is sent");
  assert.ok(t3.updates.slice(seen).some((u) => u.content?.text.startsWith("This message was not sent: ")));
  assert.match(t3.lastMessage(), line);
});

test("a question is not asked once the agent is over its budget", async () => {
  // The needs-input stream reports usage 3 times, then ends with its question open.
  const asks = start({ maxCostUsd: 1.5 });
  await asks.prompt(await asks.open(), "scenario: cost 0.5\nWithin the budget at the question");
  assert.equal(asks.elicitations(), 1, "$1.50 is not over $1.50");
  assert.deepEqual(posts(asks.agentId()), ["reply", "stop"], "the run after the answer goes over");

  // The stop fails until the question is open, as when Backstage restarts.
  let stops = 0;
  const open = start({ maxCostUsd: 1.4 }, (client) => ({
    stop: async (id) => {
      stops++;
      if ((await client.getAgent(id)).status !== "needs_input") throw new TypeError("fetch failed");
      return client.stop(id);
    },
  }));
  assert.deepEqual(await open.prompt(await open.open(), "scenario: cost 0.5\nOver the budget at the question"), { stopReason: "cancelled" });
  assert.ok(stops >= 2, "a failed stop is retried");
  assert.equal(open.elicitations(), 0);
  assert.deepEqual(posts(open.agentId()), ["stop"]);
  assert.match(open.lastMessage(), /\nBudget: stopped at \$1\.50, over the \$1\.40 budget\./);
});

test("a restart keeps the budget and the cost so far, and sends a stop that was still due", async () => {
  // The first bridge dies while its stop is on the way: it never reaches Backstage.
  let due = false;
  const first = start({}, () => ({ stop: () => ((due = true), new Promise(() => {})) }));
  const sessionId = await first.open();
  void first.prompt(sessionId, "budget: 1\nscenario: cost 0.6\nRestart me");
  await until(() => due);
  const agentId = first.agentId();
  assert.deepEqual(posts(agentId), []);

  const second = start({ maxCostUsd: 100 });
  await second.bridge.onRequest("session/load", { sessionId, cwd: tmp });
  assert.deepEqual(await second.prompt(sessionId, "Continue where you left off."), { stopReason: "cancelled" });
  assert.deepEqual(posts(agentId), ["stop"]);
  assert.equal(second.elicitations(), 0);
  assert.match(second.lastMessage(), /\nBudget: stopped at \$1\.\d\d, over the \$1\.00 budget\./);
});

test("an agent that finishes before the stop reaches it keeps its status and gets the budget line", async () => {
  const t3 = start({ maxCostUsd: 3.2 }, (client) => ({
    stop: async (id) => {
      while ((await client.getAgent(id)).status === "running") await new Promise((resolve) => setTimeout(resolve, 5));
      return client.stop(id);
    },
  }));
  // Only the last of the 7 usage events goes over, as Claude Code reports its cost at the end of a run.
  assert.deepEqual(await t3.prompt(await t3.open(), "scenario: success, scenario: cost 0.5\nWrite hello"), { stopReason: "end_turn" });
  assert.match(t3.lastMessage(), /^Cloud agent ag_\d+ succeeded\.\n[^]*\nBudget: stopped at \$3\.50, over the \$3\.20 budget\.$/);
});

test("a message after the user's Stop is followed to the end of its run, so its budget holds", async () => {
  const t3 = start({ maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  const turn = t3.prompt(sessionId, "scenario: success, scenario: cost 0.52\nWrite hello");
  await until(() => t3.updates.some((u) => u.sessionUpdate === "tool_call"));
  t3.bridge.onNotification("session/cancel", { sessionId });
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  await until(() => posts(t3.agentId()).length === 1);

  // The stopped run's last events, with its terminal status, are read only now.
  assert.deepEqual(await t3.prompt(sessionId, "Go on"), { stopReason: "cancelled" });
  assert.deepEqual(posts(t3.agentId()), ["stop", "messages", "stop"]);
  assert.match(t3.lastMessage(), /^Cloud agent ag_\d+ stopped\.\n[^]*\nBudget: stopped at \$2\.60, over the \$2\.50 budget\./);
});

test("a brief with a wrong budget fails the turn and creates no agent", async () => {
  const t3 = start({ maxCostUsd: 5 });
  const sessionId = await t3.open();
  const creates = () => fake.requests.filter((r) => r.path.endsWith("/agents")).length;
  const earlier = creates();
  await assert.rejects(() => t3.prompt(sessionId, "budget: $2.50\nWrite hello"), /Invalid budget "\$2\.50": write an amount of USD above 0/);
  assert.equal(creates(), earlier);
});

test("parseBrief reads a budget line in the header only, and rejects a wrong amount", () => {
  assert.deepEqual(parseBrief("budget: 2.50\nrepo: o/r\nDo it"), { prompt: "Do it", budget: 2.5, repo: "o/r" });
  assert.deepEqual(parseBrief("Budget:3\nDo it"), { prompt: "Do it", budget: 3 });
  assert.deepEqual(parseBrief("Do it\nbudget: 2.50"), { prompt: "Do it\nbudget: 2.50" });
  assert.deepEqual(parseBrief("Budget: fix the rounding of its total"), { prompt: "Budget: fix the rounding of its total" });
  for (const wrong of ["0", "0.00", "-1", "$2.50", "2,50", "2.50 USD", "1e3", "NaN", "Infinity", "none"]) {
    assert.throws(() => parseBrief(`budget: ${wrong}\nDo it`), /Invalid budget/, wrong);
  }
});

test("loadConfig has no budget by default and rejects a maxCostUsd that is not a number above 0", () => {
  assert.equal(config().maxCostUsd, null);
  assert.equal(config({ maxCostUsd: 2.5 }).maxCostUsd, 2.5);
  for (const wrong of [0, -1, "2.50", true]) assert.throws(() => config({ maxCostUsd: wrong }), /Invalid maxCostUsd/, String(wrong));
});

test("the budget line is in cents, and shows more decimals when cents would hide the excess", () => {
  assert.equal(budgetLine(3.1187, 2.5), "Budget: stopped at $3.12, over the $2.50 budget.");
  assert.equal(budgetLine(2.5041, 2.5), "Budget: stopped at $2.504, over the $2.50 budget.");
  assert.equal(budgetLine(1234.5, 0.125), "Budget: stopped at $1234.50, over the $0.125 budget.");
  assert.equal(budgetLine(2.5, 2.5), null);
  assert.equal(budgetLine(0.1 + 0.2, 0.3), null, "float noise is not over the budget");
  assert.equal(budgetLine(1000, null), null);
});
