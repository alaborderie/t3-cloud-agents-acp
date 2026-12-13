// @ts-check
// The cost budget: where it comes from, what it counts, and how it ends an agent.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { budgetLine } from "../src/mapping.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const usage = (/** @type {number | null} */ cost_usd) => ({ type: "usage", input_tokens: 1, output_tokens: 1, cost_usd });
const status = (/** @type {string} */ value) => ({ type: "agent.status", status: value });

/**
 * One agent whose n-th run plays `runs[n]`. As in the plugin, /stop ends an agent that is not
 * terminal as `stopped`, and changes nothing on a terminal one. An event is produced only when
 * the bridge reads it, so a stop takes effect before the next event of the run.
 * @param {any[][]} runs @param {{ failStops?: number }} [options]
 */
function fakeBackstage(runs, { failStops = 0 } = {}) {
  /** @type {any[]} */
  const log = [];
  /** @type {[string, any?][]} */
  const posts = [];
  let queue = [...(runs[0] ?? [])];
  let run = 0;
  let current = "running";
  const publish = (/** @type {any} */ event) => {
    log.push({ seq: log.length + 1, runId: `run-${run + 1}`, event });
    if (event.type === "agent.status") current = event.status;
  };
  const nextRun = () => {
    queue = [...(runs[++run] ?? [])];
    current = "running";
  };
  const agent = () => ({ id: "ag_1", status: current, openQuestions: current === "needs_input" ? [{ questionId: "ask-1", runId: "run-1", question: "Go on?" }] : [] });
  const terminal = () => ["succeeded", "failed", "stopped"].includes(current);
  return {
    posts,
    client: {
      createAgent: async (/** @type {any} */ request) => (posts.push(["create", request]), { id: "ag_1", status: "queued" }),
      getAgent: async () => agent(),
      message: async (/** @type {string} */ _id, /** @type {string} */ text) => void (posts.push(["message", text]), nextRun()),
      reply: async (/** @type {string} */ _id, /** @type {string} */ _question, /** @type {string} */ answer) => void (posts.push(["reply", answer]), nextRun()),
      stop: async () => {
        posts.push(["stop"]);
        if (failStops-- > 0) throw new TypeError("fetch failed");
        if (terminal()) return;
        queue = [];
        publish(status("stopped"));
      },
      async *events(/** @type {string} */ _id, /** @type {number} */ after) {
        for (let seq = Math.max(after, 0) + 1; ; seq++) {
          if (seq > log.length) {
            if (queue.length === 0) return;
            publish(queue.shift());
          }
          yield log[seq - 1];
        }
      },
    },
  };
}

/** @param {any} client @param {{ maxCostUsd?: number, stateDir?: string }} [options] */
function startBridge(client, { maxCostUsd, stateDir = fs.mkdtempSync(path.join(root, "s-")) } = {}) {
  /** @type {string[]} */
  const messages = [];
  /** @type {string[]} */
  const requests = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }], maxCostUsd },
    client,
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ _method, /** @type {any} */ { update }) => update.sessionUpdate === "agent_message_chunk" && messages.push(update.content.text),
        request: async (/** @type {string} */ method) => (requests.push(method), { action: "accept", content: { "ask-1": "yes" } }),
      }),
  });
  return {
    stateDir,
    messages,
    requests,
    open: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId,
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    send: (/** @type {string} */ sessionId, /** @type {string} */ text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
  };
}

const kinds = (/** @type {[string, any?][]} */ posts) => posts.map(([kind]) => kind);

test("maxCostUsd covers the agent's follow-up runs, then refuses further messages", async () => {
  const fake = fakeBackstage([
    [usage(1), usage(1.5), status("succeeded")], // exactly 2.50, which is not over
    [usage(0.62), status("succeeded")],
  ]);
  const t3 = startBridge(fake.client, { maxCostUsd: 2.5 });
  const sessionId = await t3.open();

  assert.deepEqual(await t3.send(sessionId, "Do it"), { stopReason: "end_turn" });
  assert.equal(t3.messages.at(-1), "Cloud agent ag_1 succeeded.\nPR: none");

  assert.deepEqual(await t3.send(sessionId, "More"), { stopReason: "cancelled" });
  assert.equal(t3.messages.at(-1), "Cloud agent ag_1 stopped.\nPR: none\nBudget: stopped at $3.12, over the $2.50 budget.");

  await t3.send(sessionId, "Even more");
  assert.match(t3.messages.at(-1) ?? "", /this message was not sent.*\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
  assert.deepEqual(kinds(fake.posts), ["create", "message", "stop"]);
});

test("the brief's budget line wins over maxCostUsd, stays out of the prompt, and survives a restart", async () => {
  const fake = fakeBackstage([[usage(3), status("succeeded")], [usage(1.5), status("succeeded")]]);
  const first = startBridge(fake.client, { maxCostUsd: 1 });
  const sessionId = await first.open();
  assert.deepEqual(await first.send(sessionId, "repo: a/b\nbudget: 4\nbranch: feat/x\nDo it"), { stopReason: "end_turn" });
  const { repo, branch, prompt } = fake.posts[0][1];
  assert.deepEqual({ repo, branch, prompt }, { repo: "a/b", branch: "feat/x", prompt: "Do it" });

  const second = startBridge(fake.client, { maxCostUsd: 1, stateDir: first.stateDir });
  await second.load(sessionId);
  await second.send(sessionId, "More");
  assert.match(second.messages.at(-1) ?? "", /\nBudget: stopped at \$4\.50, over the \$4\.00 budget\.$/);
  assert.deepEqual(kinds(fake.posts), ["create", "message", "stop"]);
});

test("a failed stop is sent again, and an agent over its budget asks no question", async () => {
  const fake = fakeBackstage([[usage(3), status("needs_input")]], { failStops: 1 });
  const t3 = startBridge(fake.client, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.send(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(kinds(fake.posts), ["create", "stop", "stop"]);
  assert.deepEqual(t3.requests, []);
  assert.match(t3.messages.at(-1) ?? "", /Budget: stopped at \$3\.00/);
});

test("a bridge that died before it sent the stop sends it after the restart, whatever the prompt", async () => {
  for (const text of ["Continue where you left off.", "yes, go on"]) {
    const fake = fakeBackstage([[usage(3), status("needs_input")]]);
    const first = startBridge({ ...fake.client, stop: () => new Promise(() => {}) }, { maxCostUsd: 2.5 });
    const sessionId = await first.open();
    void first.send(sessionId, "Do it");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The agent reached its question while the bridge was down.
    for await (const _ of fake.client.events("ag_1", 1));

    const second = startBridge(fake.client, { stateDir: first.stateDir });
    await second.load(sessionId);
    assert.deepEqual(await second.send(sessionId, text), { stopReason: "cancelled" });
    assert.deepEqual(kinds(fake.posts), ["create", "stop"], "the agent gets no answer");
    assert.deepEqual(second.requests, []);
    assert.match(second.messages.at(-1) ?? "", /Budget: stopped at \$3\.00, over the \$2\.50 budget\.$/);
  }
});

test("the budget line gives the real amounts, and says stopped only for a stopped agent", () => {
  assert.equal(budgetLine("stopped", 2.503, 2.5), "Budget: stopped at $2.503, over the $2.50 budget.");
  assert.equal(budgetLine("stopped", 0.0061, 0.005), "Budget: stopped at $0.01, over the $0.005 budget.");
  assert.equal(budgetLine("succeeded", 3.12, 2.5), "Budget: spent $3.12, over the $2.50 budget.");
  assert.equal(budgetLine("stopped", 0.1 + 0.2, 0.3), null, "a float error is not over the budget");
});

test("an invalid budget is an error, not an agent without a budget", () => {
  for (const value of ["", "abc", "0", "-1", "$2.50", "2,50", "2.50 USD", ".50 USD"]) assert.throws(() => parseBrief(`budget: ${value}\nDo it`), /Invalid budget/);
  assert.equal(parseBrief("Budget: 2.50\nDo it").budgetUsd, 2.5);
  assert.deepEqual(parseBrief("Budget: fix the totals page"), { prompt: "Budget: fix the totals page" });

  const file = path.join(root, "config.json");
  const load = (/** @type {unknown} */ maxCostUsd) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://x", token: "cat_x", maxCostUsd }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(2.5), 2.5);
  assert.equal(load(undefined), null);
  for (const value of ["2.50", 0, -1]) assert.throws(() => load(value), /Invalid maxCostUsd/);
});
