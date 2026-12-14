// @ts-check
// The cost budget of a cloud agent: where it comes from, when the bridge stops the agent, and
// what the final message says.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { BackstageError, backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { budgetOverrun } from "../src/mapping.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

const AGENT = "ag_budget";
const RESUME = "Continue where you left off. Your last turn was cut short.";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tempDir = () => fs.mkdtempSync(path.join(root, "t-"));

/** @param {number | null} cost */
const usage = (cost) => ({ type: "usage", input_tokens: 10, output_tokens: 1, cost_usd: cost });
/** @param {string} value */
const status = (value) => ({ type: "agent.status", status: value });
const call = (/** @type {string} */ id) => ({ type: "tool.call", call_id: id, name: "bash", kind: "shell", input: { command: id } });

/**
 * A cloud agent in memory. `runs[n]` holds the events of its n-th run. The stream waits after
 * the last event until the agent stops or gets another run, and closes on a terminal status.
 * @param {any[][]} runs
 */
function cloudAgent(runs) {
  /** @type {any[]} */
  const log = [];
  /** @type {Set<() => void>} */
  const waiters = new Set();
  let current = "queued";
  let started = 0;
  /** @param {any[]} events */
  const publish = (...events) => {
    for (const event of events) log.push({ seq: log.length + 1, runId: `run-${started}`, event });
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const nextRun = () => {
    current = "running";
    publish(...(runs[started++] ?? []));
  };
  const ended = () => ["succeeded", "failed", "stopped"].includes(current);
  const agent = {
    /** @type {string[]} */
    posts: [],
    /** @type {unknown[]} errors that the next stop calls throw */
    stopErrors: [],
    /** How many stop calls are accepted but come too late for the run. */
    lateStops: 0,
    /** Lets the agent end by itself just before a stop arrives. @type {string | null} */
    endsBeforeStop: null,
    view: () => ({
      id: AGENT,
      status: current,
      branch: "cloud-agent/budget",
      openQuestions: current === "needs_input" ? [{ questionId: "ask-1", runId: "run-1", question: "Go on?" }] : [],
    }),
    createAgent: async (/** @type {any} */ request) => {
      agent.posts.push(`create ${request.prompt}`);
      nextRun();
      return { ...agent.view(), status: "queued" };
    },
    getAgent: async () => agent.view(),
    reply: async (/** @type {string} */ _id, /** @type {string} */ _question, /** @type {string} */ answer) => {
      agent.posts.push(`reply ${answer}`);
      nextRun();
    },
    message: async (/** @type {string} */ _id, /** @type {string} */ text) => {
      agent.posts.push(`message ${text}`);
      nextRun();
    },
    stop: async () => {
      agent.posts.push("stop");
      if (agent.endsBeforeStop) {
        current = agent.endsBeforeStop;
        publish(status(current));
      }
      const error = agent.stopErrors.shift();
      if (error) throw error;
      if (ended() || agent.lateStops-- > 0) return;
      current = "stopped";
      publish(status("stopped"));
    },
    async *events(/** @type {string} */ _id, /** @type {number} */ after, /** @type {AbortSignal} */ signal) {
      for (let cursor = Math.max(after, 0); ; cursor++) {
        while (cursor >= log.length) {
          if (ended()) return;
          await new Promise((resolve, reject) => {
            waiters.add(() => resolve(undefined));
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        const envelope = log[cursor];
        if (envelope.event.type === "agent.status" && cursor === log.length - 1) current = envelope.event.status;
        yield envelope;
      }
    },
  };
  return agent;
}

/** @param {any} client @param {{ stateDir?: string, maxCostUsd?: number, answer?: string }} [options] */
function startBridge(client, options = {}) {
  const stateDir = options.stateDir ?? tempDir();
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const questions = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", defaultModel: "opus", models: [{ id: "opus", name: "Opus", tier: "opus" }], maxCostUsd: options.maxCostUsd },
    client,
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ _method, /** @type {any} */ params) => updates.push(params.update),
        request: async (/** @type {string} */ _method, /** @type {any} */ params) => {
          questions.push(params);
          return { action: "accept", content: { "ask-1": options.answer ?? "yes" } };
        },
      }),
  });
  return {
    bridge,
    stateDir,
    updates,
    questions,
    open: async () => /** @type {string} */ (/** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId),
    /** @param {string} sessionId @param {string} text */
    prompt: (sessionId, text) => bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    /** @returns {string[]} the lines of the last message in the thread */
    final: () => updates.at(-1).content.text.split("\n"),
  };
}

// ---------------------------------------------------------------------------------------------
// Where the budget comes from

test("the budget header is read with the other header lines and removed from the prompt", () => {
  assert.deepEqual(parseBrief("repo: o/r\nbudget: 2.50\nbranch: feat/x\nDo it"), { prompt: "Do it", repo: "o/r", branch: "feat/x", budgetUsd: 2.5 });
  assert.deepEqual(parseBrief("Budget: 3\r\nDo it"), { prompt: "Do it", budgetUsd: 3 });
  assert.deepEqual(parseBrief("Do it\nbudget: 2.50"), { prompt: "Do it\nbudget: 2.50" }, "only the header counts");
});

test("a budget header that is not an amount above 0 fails the turn before an agent is created", async () => {
  for (const value of ["", "0", "-1", "$2.50", "2,50", "2.50 USD", "low", "1e3", "Infinity"]) {
    assert.throws(() => parseBrief(`budget: ${value}\nDo it`), /Invalid budget .* such as "budget: 2\.50"/, value);
  }
  const agent = cloudAgent([]);
  const t3 = startBridge(agent);
  await assert.rejects(t3.prompt(await t3.open(), "budget: low\nDo it"), /Invalid budget "low"/);
  assert.deepEqual(agent.posts, []);
});

test("maxCostUsd is read from the config file, has no default, and must be a number above 0", () => {
  const load = (/** @type {object} */ extra) => {
    const file = path.join(tempDir(), "config.json");
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "cat_x", ...extra }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load({ maxCostUsd: 2.5 }), 2.5);
  assert.equal(load({}), undefined);
  assert.equal(load({ maxCostUsd: null }), undefined);
  for (const maxCostUsd of [0, -1, "2.50", true]) assert.throws(() => load({ maxCostUsd }), /Invalid maxCostUsd/);
});

// ---------------------------------------------------------------------------------------------
// The amounts

test("the overrun names both amounts, with more decimals only when two would mislead", () => {
  assert.equal(budgetOverrun(3.1249, 2.5), "$3.12, over the $2.50 budget");
  assert.equal(budgetOverrun(0.1430238, 0.14), "$0.143, over the $0.14 budget");
  assert.equal(budgetOverrun(0.02, 0.005), "$0.02, over the $0.005 budget");
  assert.equal(budgetOverrun(2.5, 2.5), null, "a cost equal to the budget is not over it");
  assert.equal(budgetOverrun(0.1 + 0.2, 0.3), null, "float rounding is not an overrun");
  assert.equal(budgetOverrun(100, null), null);
});

// ---------------------------------------------------------------------------------------------
// When the bridge stops the agent

test("the agent is stopped once when its running cost goes over maxCostUsd", async () => {
  const agent = cloudAgent([[status("running"), usage(1.5), call("a"), usage(1), call("b"), usage(0.62), call("c")]]);
  const t3 = startBridge(agent, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(agent.posts, ["create Do it", "stop"]);
  assert.deepEqual(t3.final(), [`Cloud agent ${AGENT} stopped.`, "Branch: cloud-agent/budget", "PR: none", "Budget: stopped at $3.12, over the $2.50 budget."]);
});

test("the brief's budget wins over maxCostUsd, whether it is higher or lower", async () => {
  const run = [status("running"), usage(3.12), status("succeeded")];
  const higher = cloudAgent([run]);
  const t3 = startBridge(higher, { maxCostUsd: 1 });
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 5\nDo it"), { stopReason: "end_turn" });
  assert.deepEqual(higher.posts, ["create Do it"]);
  assert.equal(t3.final().at(-1), "PR: none");

  const lower = cloudAgent([run.slice(0, 2)]);
  const other = startBridge(lower, { maxCostUsd: 5 });
  await other.prompt(await other.open(), "budget: 2.50\nDo it");
  assert.deepEqual(lower.posts, ["create Do it", "stop"]);
  assert.equal(other.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("without a budget the cost never stops the agent", async () => {
  const agent = cloudAgent([[status("running"), usage(1000), status("succeeded")]]);
  const t3 = startBridge(agent);
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "end_turn" });
  assert.deepEqual(agent.posts, ["create Do it"]);
  assert.equal(t3.final().at(-1), "PR: none");
});

test("the budget adds up the cost of follow-up runs, and an agent over it takes no more messages", async () => {
  const agent = cloudAgent([
    [status("running"), usage(2), status("succeeded")],
    [status("running"), usage(1.12)],
  ]);
  const t3 = startBridge(agent, { maxCostUsd: 2.5 });
  const sessionId = await t3.open();
  assert.deepEqual(await t3.prompt(sessionId, "Do it"), { stopReason: "end_turn" });
  assert.deepEqual(await t3.prompt(sessionId, "More"), { stopReason: "cancelled" });
  assert.deepEqual(agent.posts, ["create Do it", "message More", "stop"]);
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");

  assert.deepEqual(await t3.prompt(sessionId, "Even more"), { stopReason: "cancelled" });
  assert.deepEqual(agent.posts.slice(3), [], "the message is not sent and the stopped agent is not stopped again");
  assert.ok(t3.updates.some((u) => /over its budget, so this message was not sent/.test(u.content?.text)));
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("an agent over its budget that ends on a question is stopped, and T3 is not asked", async () => {
  const agent = cloudAgent([[status("running"), usage(3.12), status("needs_input")]]);
  agent.lateStops = 1;
  const t3 = startBridge(agent, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(agent.posts, ["create Do it", "stop", "stop"], "the stop is sent again for the waiting agent");
  assert.equal(t3.questions.length, 0);
  assert.equal(agent.view().status, "stopped");
  assert.equal(t3.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

test("a stop that fails is sent again", async () => {
  const agent = cloudAgent([[status("running"), usage(3.12)]]);
  agent.stopErrors = [new TypeError("fetch failed"), new BackstageError("POST", "/stop", 502, "bad gateway")];
  const t3 = startBridge(agent, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "cancelled" });
  assert.deepEqual(agent.posts, ["create Do it", "stop", "stop", "stop"]);
});

test("an agent that ends by itself before the stop arrives keeps its result", async () => {
  const agent = cloudAgent([[status("running"), usage(3.12)]]);
  agent.endsBeforeStop = "succeeded";
  agent.stopErrors = [new BackstageError("POST", "/stop", 409, "not running")];
  const t3 = startBridge(agent, { maxCostUsd: 2.5 });
  assert.deepEqual(await t3.prompt(await t3.open(), "Do it"), { stopReason: "end_turn" });
  assert.deepEqual(t3.final(), [`Cloud agent ${AGENT} succeeded.`, "Branch: cloud-agent/budget", "PR: none", "Budget: stopped at $3.12, over the $2.50 budget."]);
});

test("after a T3 restart the bridge still knows the agent's budget and cost", async () => {
  const agent = cloudAgent([[status("running"), usage(2), status("needs_input")], [status("running"), usage(1.12)]]);
  const stateDir = tempDir();
  const first = startBridge(agent, { stateDir });
  const sessionId = await first.open();
  await first.prompt(sessionId, "budget: 2.50\nDo it");
  assert.deepEqual(agent.posts, ["create Do it", "reply yes", "stop"], "the reply's run counts too");

  // A crash between reading the cost and stopping the agent leaves this state behind.
  const running = cloudAgent([[status("running"), usage(3.12)]]);
  await running.createAgent({ prompt: "Do it" });
  const file = path.join(stateDir, "sessions", `${sessionId}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(record.budgetUsd, 2.5);
  fs.writeFileSync(file, JSON.stringify({ ...record, stream: { ...record.stream, lastSeq: 2 } }));
  const second = startBridge(running, { stateDir, maxCostUsd: 100 });
  await second.bridge.onRequest("session/load", { sessionId });
  assert.deepEqual(await second.prompt(sessionId, RESUME), { stopReason: "cancelled" });
  assert.deepEqual(running.posts, ["create Do it", "stop"]);
  assert.equal(second.final().at(-1), "Budget: stopped at $3.12, over the $2.50 budget.");
});

// ---------------------------------------------------------------------------------------------
// Over HTTP, with the recorded Claude stream, which reports its cost of $0.1430238 at the end

test("a recorded run over its budget reaches POST /stop on the fake Backstage", async (t) => {
  const fake = await startFakeBackstage({ paceMs: 50 });
  t.after(fake.close);
  const t3 = startBridge(backstageClient({ backstageUrl: fake.url, token: fake.token }));
  assert.deepEqual(await t3.prompt(await t3.open(), "budget: 0.10\nscenario: success\nWrite hello"), { stopReason: "cancelled" });
  const posts = fake.requests.filter((r) => r.method === "POST");
  assert.deepEqual(posts.map((r) => r.path), ["/api/cloud-agents/agents", "/api/cloud-agents/agents/ag_0001/stop"]);
  assert.equal(posts[0].body.prompt, "scenario: success\nWrite hello");
  assert.equal(t3.final().at(-1), "Budget: stopped at $0.14, over the $0.10 budget.");
});

test("a follow-up after Stop follows the new run to its end instead of ending on the old run's status", async (t) => {
  const fake = await startFakeBackstage({ paceMs: 10 });
  t.after(fake.close);
  const t3 = startBridge(backstageClient({ backstageUrl: fake.url, token: fake.token }), { maxCostUsd: 0.2 });
  const sessionId = await t3.open();
  const turn = t3.prompt(sessionId, "scenario: success\nWrite hello");
  while (!t3.updates.some((u) => u.sessionUpdate === "tool_call")) await new Promise((resolve) => setTimeout(resolve, 5));
  t3.bridge.onNotification("session/cancel", { sessionId });
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  while (!fake.requests.some((r) => r.path.endsWith("/stop"))) await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(await t3.prompt(sessionId, "Go on"), { stopReason: "end_turn" });
  assert.match(t3.final()[0], /^Cloud agent ag_0001 succeeded\.$/);
});
