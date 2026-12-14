// @ts-check
// The cost budget: where it comes from, when the bridge stops the agent, and what the thread shows.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { finalSummary, overBudget } from "../src/mapping.mjs";

const AGENT = "ag_budget";
const RESUME = "Continue where you left off. Your last turn was cut short.";
const TERMINAL = ["succeeded", "failed", "stopped"];

/** @param {number | null} cost */
const usage = (cost) => ({ type: "usage", input_tokens: 10, output_tokens: 1, cost_usd: cost });
/** @param {string} value */
const status = (value) => ({ type: "agent.status", status: value });

/**
 * A Backstage whose agent plays one list of events per run. As in the real plugin, a message or an
 * answer starts the next run, and a stop ends the agent unless it is already terminal. `stopLate`
 * lets the current run end on its own after the stop, as when the runner was already finishing.
 * @param {any[][]} runs @param {{ stopLate?: boolean, stopErrors?: Error[] }} [options]
 */
function fakeClient(runs, options = {}) {
  /** @type {string[]} */
  const posts = [];
  /** @type {any[]} */
  const log = [];
  /** @type {any[]} */
  let queue = [];
  let current = "queued";
  let started = 0;
  /** @param {any} event */
  const publish = (event) => {
    log.push({ seq: log.length + 1, runId: `run-${started}`, event });
    if (event.type === "agent.status") current = event.status;
  };
  const startRun = () => {
    started++;
    queue = [status("running"), ...(runs.shift() ?? [])];
    current = "running";
  };
  const view = () => ({ id: AGENT, status: current, runs: Array.from({ length: started }, (_, index) => ({ id: `run-${index + 1}` })), openQuestions: current === "needs_input" ? [{ questionId: "ask-1", runId: `run-${started}`, question: "Go on?" }] : [] });
  const client = {
    createAgent: async (/** @type {any} */ body) => (posts.push(`create ${body.prompt}`), startRun(), view()),
    getAgent: async () => view(),
    reply: async () => (posts.push("reply"), startRun()),
    message: async (/** @type {string} */ id, /** @type {string} */ text) => (posts.push(`message ${text}`), startRun()),
    stop: async () => {
      posts.push("stop");
      const error = options.stopErrors?.shift();
      if (error) throw error;
      if (TERMINAL.includes(current) || (options.stopLate && queue.length > 0)) return;
      queue = [];
      publish(status("stopped"));
    },
    async *events(/** @type {string} */ id, /** @type {number} */ after) {
      for (let next = Math.max(after, 0); ; next++) {
        if (next === log.length) {
          if (queue.length === 0) return;
          publish(queue.shift());
        }
        yield log[next];
      }
    },
  };
  return { client, posts };
}

/** @param {import("node:test").TestContext} t @param {any} client @param {number | null} maxCostUsd */
function setup(t, client, maxCostUsd) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  /** @type {string[]} */
  const messages = [];
  /** @type {any[]} */
  const questions = [];
  const acp = /** @type {any} */ ({
    notify: (/** @type {string} */ method, /** @type {any} */ { update }) => update.sessionUpdate === "agent_message_chunk" && messages.push(update.content.text),
    request: async (/** @type {string} */ method, /** @type {any} */ params) => (questions.push(params), { action: "accept", content: { "ask-1": "yes" } }),
  });
  const start = (/** @type {number | null} */ budget) =>
    createBridge({
      config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", maxCostUsd: budget, defaultModel: "opus", models: [{ id: "opus", name: "Opus", tier: "opus" }] },
      client,
      acp: () => acp,
    });
  let bridge = start(maxCostUsd);
  return {
    messages,
    questions,
    open: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId,
    /** @param {string} sessionId @param {string} text @returns {Promise<any>} */
    send: (sessionId, text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    /** A new bridge process with another config loads the session. @param {string} sessionId @param {number | null} budget */
    async restart(sessionId, budget) {
      bridge = start(budget);
      await bridge.onRequest("session/load", { sessionId, cwd: stateDir });
    },
  };
}

test("the budget covers follow-up messages, and an agent over it gets no more of them", async (t) => {
  const { client, posts } = fakeClient([
    [usage(1.5), status("succeeded")],
    [usage(1.62), usage(5), status("succeeded")],
  ]);
  const t3 = setup(t, client, 2.5);
  const session = await t3.open();
  assert.deepEqual(await t3.send(session, "Build it"), { stopReason: "end_turn" });
  assert.doesNotMatch(t3.messages.join(""), /Budget/);

  // The budget is the one the agent was created with, also after a restart with another config.
  await t3.restart(session, 100);
  assert.deepEqual(await t3.send(session, "More"), { stopReason: "cancelled" });
  assert.deepEqual(posts, ["create Build it", "message More", "stop"]);
  assert.deepEqual(t3.messages.at(-1)?.split("\n"), [`Cloud agent ${AGENT} stopped.`, "PR: none", "Budget: stopped at $3.12, over the $2.50 budget."]);

  await t3.send(session, "Even more");
  assert.equal(posts.length, 3, "the bridge posts nothing to the agent");
  assert.match(t3.messages.at(-2) ?? "", /^Your message was not sent/);
  assert.match(t3.messages.at(-1) ?? "", /\nBudget: stopped at \$3\.12, over the \$2\.50 budget\.$/);
});

test("the brief's budget wins over the config, and an agent without a budget is not stopped", async (t) => {
  const spend = () => fakeClient([[usage(3), status("succeeded")]]);
  for (const { config, text, stopped } of [
    { config: 1, text: "budget: 4\nDo it", stopped: false },
    { config: null, text: "repo: a/b\nbudget: 2.50\nbase: dev\nDo it", stopped: true },
    { config: null, text: "Do it", stopped: false },
    { config: 3, text: "Do it", stopped: false },
  ]) {
    const { client, posts } = spend();
    const t3 = setup(t, client, config);
    await t3.send(await t3.open(), text);
    assert.deepEqual(posts, ["create Do it", ...(stopped ? ["stop"] : [])], `config ${config}, brief ${JSON.stringify(text)}`);
    assert.equal(t3.messages.at(-1)?.includes("Budget:"), stopped);
  }
});

test("a run that ends with a question before the stop reaches it is stopped, not asked", async (t) => {
  const { client, posts } = fakeClient([[usage(3), status("needs_input")]], { stopLate: true });
  const t3 = setup(t, client, 1);
  assert.deepEqual(await t3.send(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(posts, ["create Do it", "stop", "stop"]);
  assert.equal(t3.questions.length, 0);
});

test("a run that succeeds before the stop reaches it is not reported as stopped", async (t) => {
  const { client } = fakeClient([[usage(3), status("succeeded")]], { stopLate: true });
  const t3 = setup(t, client, 1);
  assert.deepEqual(await t3.send(await t3.open(), "Do it"), { stopReason: "end_turn" });
  assert.match(t3.messages.at(-1) ?? "", /succeeded\.[^]*\nBudget: finished at \$3\.00, over the \$1\.00 budget\.$/);
});

test("a stop that Backstage fails is sent again, also by the bridge that resumes after a restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, posts } = fakeClient([[usage(3), usage(1), status("succeeded")]], { stopErrors: [new Error("fetch failed")] });
  const t3 = setup(t, client, 1);
  const session = await t3.open();
  void t3.send(session, "Do it");
  while (!posts.includes("stop")) await new Promise((resolve) => setImmediate(resolve));
  // The first bridge now waits to reconnect; its process ends here.
  await t3.restart(session, null);
  assert.deepEqual(await t3.send(session, RESUME), { stopReason: "cancelled" });
  assert.deepEqual(posts, ["create Do it", "stop", "stop"]);
  assert.match(t3.messages.at(-1) ?? "", /Budget: stopped at \$3\.00, over the \$1\.00 budget\./);
});

for (const end of ["succeeded", "needs_input"]) {
  for (const text of [RESUME, "Go on"]) {
    test(`a second run that goes over the budget and ends ${end} like the first while T3 is down gets no new run from "${text}"`, async (t) => {
      const { client, posts } = fakeClient([[usage(0.4), status(end)], [usage(3), status(end)], [status("succeeded")]]);
      const t3 = setup(t, client, 1);
      const session = await t3.open();
      // T3 goes down before the bridge shows any event of the second run; the agent runs on.
      const events = client.events;
      let followed = false;
      client.events = async function* (id, after) {
        for await (const envelope of events(id, after)) {
          if (envelope.runId === "run-2") {
            followed = true;
            await new Promise(() => {});
          }
          yield envelope;
        }
      };
      const first = t3.send(session, "Do it");
      if (end === "succeeded") void first.then(() => t3.send(session, "More"));
      while (!followed) await new Promise((resolve) => setImmediate(resolve));
      client.events = events;
      for await (const envelope of client.events(AGENT, -1)) if (envelope.runId === "run-2" && envelope.event.status === end) break;

      await t3.restart(session, null);
      await t3.send(session, text);
      assert.deepEqual(posts.filter((post) => post !== "stop"), ["create Do it", end === "succeeded" ? "message More" : "reply"]);
      assert.equal(t3.questions.length, end === "succeeded" ? 0 : 1, "the second run's question is not asked");
      assert.match(t3.messages.at(-1) ?? "", /Budget: (stopped|finished) at \$3\.40, over the \$1\.00 budget\./);
    });
  }
}

test("a budget that is not an amount above 0 is an error, not an agent without a budget", (t) => {
  for (const value of ["", "0", "-1", "abc", "2,50", "2.50 EUR"]) assert.throws(() => parseBrief(`budget: ${value}\nDo it`), /budget must be an amount/, value);
  assert.deepEqual(parseBrief("Budget: 2.50\nDo it"), { prompt: "Do it", budgetUsd: 2.5 });
  assert.deepEqual(parseBrief("budget: 2.50\r\nrepo: a/b\r\nDo it"), { prompt: "Do it", budgetUsd: 2.5, repo: "a/b" }, "CRLF lines");
  assert.deepEqual(parseBrief("Do it\nbudget: lots"), { prompt: "Do it\nbudget: lots" }, "only the header counts");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const load = (/** @type {unknown} */ maxCostUsd) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "cat_x", maxCostUsd }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(undefined), null);
  assert.equal(load(2.5), 2.5);
  for (const value of [0, -1, "5"]) assert.throws(() => load(value), /maxCostUsd in .* must be a number/);
});

test("the budget line never shows a cost that reads as within the budget", () => {
  const line = (/** @type {number} */ cost, /** @type {number} */ budget) =>
    /** @type {any} */ (finalSummary({ id: AGENT, status: "stopped" }, null, null, cost, budget)).content.text.split("\n").at(-1);
  assert.equal(line(2.5004, 2.5), "Budget: stopped at $2.5004, over the $2.5000 budget.");
  assert.equal(line(0.1430238, 0.005), "Budget: stopped at $0.143, over the $0.005 budget.");
  assert.equal(overBudget(0.1 + 0.2, 0.3), false, "float error is not spending");
});
