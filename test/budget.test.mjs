// @ts-check
// The cost budget: where it comes from, when it stops the agent, and what the thread says.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";
import { finalSummary } from "../src/mapping.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const RESUME = "Continue where you left off. Your last turn was cut short.";
const QUESTION = { questionId: "ask-1", runId: "run-1", question: "Go on?", options: ["yes", "no"] };
const usage = (/** @type {number | null} */ cost) => ({ type: "usage", input_tokens: 1, output_tokens: 1, cost_usd: cost });
const status = (/** @type {string} */ value) => ({ type: "agent.status", status: value });

/**
 * Backstage around one agent, with the plugin's stop rules: a running agent becomes `stopped`
 * when its Job ends, an idle one at once, and a terminal one does not change.
 * `runs` holds the events of each run. A run ends early at the event after a stop, unless
 * `lateStop` is set: then the run's remaining events are already on their way.
 * @param {{ runs: any[][], lateStop?: boolean, stopFailures?: number }} options
 */
function fakeBackstage({ runs, lateStop = false, stopFailures = 0 }) {
  /** @type {any[]} */
  const log = [];
  /** @type {string[]} */
  const calls = [];
  let run = -1;
  let next = 0;
  let current = "queued";
  let stopRequested = false;
  const terminal = () => ["succeeded", "failed", "stopped"].includes(current);
  const append = (/** @type {any} */ event) => {
    if (event.type === "agent.status") current = event.status;
    log.push({ seq: log.length + 1, runId: `run-${run + 1}`, event });
  };
  const start = () => ((run += 1), (next = 0), (stopRequested = false), (current = "running"));
  const agent = () => ({ id: "ag_1", status: current, branch: "cloud-agent/1", openQuestions: current === "needs_input" ? [QUESTION] : [] });
  const client = {
    createAgent: async (/** @type {any} */ request) => (calls.push(`create ${request.prompt}`), start(), agent()),
    getAgent: async () => agent(),
    reply: async () => (calls.push("reply"), start(), agent()),
    message: async () => (calls.push("message"), start(), agent()),
    stop: async () => {
      calls.push("stop");
      if (stopFailures-- > 0) throw new BackstageError("POST", "/agents/ag_1/stop", 503, "unavailable");
      if (current === "needs_input") append(status("stopped"));
      else if (!terminal()) stopRequested = true;
    },
    events: async function* (/** @type {string} */ _id, /** @type {number} */ lastSeq) {
      for (let seq = Math.max(lastSeq, 0); ; seq++) {
        if (seq === log.length) {
          if (terminal() || next === runs[run].length) return;
          if (stopRequested && !lateStop) append(status("stopped"));
          else append(runs[run][next++]);
        }
        yield log[seq];
      }
    },
  };
  return { client, calls };
}

/** @param {ReturnType<typeof fakeBackstage>} backstage @param {{ maxCostUsd?: number | null, stateDir?: string }} [options] */
function openBridge(backstage, { maxCostUsd = null, stateDir = fs.mkdtempSync(path.join(root, "s-")) } = {}) {
  /** @type {any[]} */
  const updates = [];
  let questions = 0;
  const acp = {
    notify: (/** @type {string} */ _method, /** @type {any} */ params) => void updates.push(params.update),
    request: async () => ((questions += 1), { action: "accept", content: { "ask-1": "yes" } }),
  };
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", maxCostUsd, defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }] },
    client: /** @type {any} */ (backstage.client),
    acp: () => /** @type {any} */ (acp),
  });
  return {
    stateDir,
    questions: () => questions,
    open: async () => /** @type {string} */ (/** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId),
    load: (/** @type {string} */ sessionId) => bridge.onRequest("session/load", { sessionId }),
    /** Sends one prompt and returns its stop reason and the text it showed. @param {string} sessionId @param {string} text */
    async prompt(sessionId, text) {
      const from = updates.length;
      const result = /** @type {any} */ (await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }));
      const shown = updates.slice(from).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text);
      return { stopReason: result.stopReason, text: shown.join(""), final: shown.at(-1) };
    },
  };
}

const LONG_RUN = [usage(1.5), usage(1), usage(0.62), usage(5), status("succeeded")];

test("the brief's budget wins over the config, stops the agent once, and is not sent to it", async () => {
  const backstage = fakeBackstage({ runs: [LONG_RUN] });
  const bridge = openBridge(backstage, { maxCostUsd: 100 });
  const turn = await bridge.prompt(await bridge.open(), "repo: o/r\nbudget: 2.50\nDo it");
  assert.deepEqual(backstage.calls, ["create Do it", "stop"], "a cost equal to the budget does not stop the agent");
  assert.equal(turn.stopReason, "cancelled");
  assert.equal(turn.final, "Cloud agent ag_1 stopped.\nBranch: cloud-agent/1\nPR: none\nBudget: stopped at $3.12, over the $2.50 budget.");
});

test("without a budget the agent runs to its end", async () => {
  const backstage = fakeBackstage({ runs: [LONG_RUN] });
  const bridge = openBridge(backstage);
  const turn = await bridge.prompt(await bridge.open(), "Do it");
  assert.deepEqual(backstage.calls, ["create Do it"]);
  assert.equal(turn.final, "Cloud agent ag_1 succeeded.\nBranch: cloud-agent/1\nPR: none");
});

test("the config's budget covers follow-up runs and survives a restart, and an agent over it gets no more messages", async () => {
  const backstage = fakeBackstage({ runs: [[usage(1.5), status("succeeded")], [usage(1.5), usage(1), status("succeeded")]] });
  const first = openBridge(backstage, { maxCostUsd: 2 });
  const sessionId = await first.open();
  assert.doesNotMatch((await first.prompt(sessionId, "Do it")).text, /Budget/);

  const second = openBridge(backstage, { stateDir: first.stateDir });
  await second.load(sessionId);
  const followUp = await second.prompt(sessionId, "More");
  assert.match(followUp.final, /^Cloud agent ag_1 stopped\.[^]*\nBudget: stopped at \$3\.00, over the \$2\.00 budget\.$/);
  const refused = await second.prompt(sessionId, "Even more");
  assert.match(refused.text, /^This message was not sent: cloud agent ag_1 is over its budget\.\n\n[^]*\nBudget: stopped at \$3\.00, over the \$2\.00 budget\.$/);
  assert.deepEqual(backstage.calls, ["create Do it", "message", "stop"]);
});

test("a stop that fails is sent again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pump = setInterval(() => t.mock.timers.runAll(), 1);
  t.after(() => clearInterval(pump));
  const backstage = fakeBackstage({ runs: [LONG_RUN], stopFailures: 2 });
  const bridge = openBridge(backstage, { maxCostUsd: 1 });
  const turn = await bridge.prompt(await bridge.open(), "Do it");
  assert.deepEqual(backstage.calls, ["create Do it", "stop", "stop", "stop"]);
  assert.match(turn.final, /Budget: stopped at \$1\.50, over the \$1\.00 budget\.$/);
});

test("a question that beats the stop is not asked, and the waiting agent is stopped", async () => {
  const backstage = fakeBackstage({ runs: [[usage(3), status("needs_input")]], lateStop: true });
  const bridge = openBridge(backstage, { maxCostUsd: 2 });
  const turn = await bridge.prompt(await bridge.open(), "Do it");
  assert.equal(bridge.questions(), 0);
  assert.deepEqual(backstage.calls, ["create Do it", "stop", "stop"]);
  assert.match(turn.final, /^Cloud agent ag_1 stopped\.[^]*Budget: stopped at \$3\.00, over the \$2\.00 budget\.$/);
});

test("a restart between the cost and the stop stops the agent on resume", async () => {
  const backstage = fakeBackstage({ runs: [LONG_RUN] });
  const first = openBridge(backstage, { maxCostUsd: 1 });
  const sessionId = await first.open();
  const { stop } = backstage.client;
  // The first bridge dies in the stop call: Backstage never gets it.
  const reached = new Promise((resolve) => (backstage.client.stop = () => (resolve(undefined), new Promise(() => {}))));
  void first.prompt(sessionId, "Do it");
  await reached;
  backstage.client.stop = stop;

  const second = openBridge(backstage, { stateDir: first.stateDir });
  await second.load(sessionId);
  const turn = await second.prompt(sessionId, RESUME);
  assert.deepEqual(backstage.calls, ["create Do it", "stop"]);
  assert.match(turn.final, /Budget: stopped at \$1\.50, over the \$1\.00 budget\.$/);
});

test("a run that ends before the stop reaches it is not reported as stopped", async () => {
  const backstage = fakeBackstage({ runs: [[usage(3.12), status("succeeded")]], lateStop: true });
  const bridge = openBridge(backstage, { maxCostUsd: 2.5 });
  const turn = await bridge.prompt(await bridge.open(), "Do it");
  assert.equal(turn.stopReason, "end_turn");
  assert.match(turn.final, /^Cloud agent ag_1 succeeded\.[^]*\nBudget: finished at \$3\.12, over the \$2\.50 budget\.$/);
});

test("a budget that is not a positive amount is an error, in the brief and in the config", async () => {
  for (const value of ["$2.50", "2,50", "2.50 USD", "0", "-1", "abc", ""]) {
    assert.throws(() => parseBrief(`budget: ${value}\nDo it`), /must be a positive number of USD/, value);
  }
  assert.deepEqual(parseBrief("Budget: 2.50\r\nbase: dev\nDo it\nbudget: 9"), { budget: 2.5, base: "dev", prompt: "Do it\nbudget: 9" });

  const file = path.join(root, "config.json");
  const load = (/** @type {unknown} */ maxCostUsd) => {
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://x", token: "cat_x", maxCostUsd }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load(undefined), null);
  assert.equal(load(2.5), 2.5);
  for (const value of [0, -1, "2.50"]) assert.throws(() => load(value), /maxCostUsd .* must be a positive number of USD/);
});

test("the budget line never shows a cost equal to its budget", () => {
  const line = (/** @type {number} */ costUsd, /** @type {number} */ maxCostUsd) =>
    /** @type {any} */ (finalSummary({ id: "ag_1", status: "stopped" }, null, null, { costUsd, maxCostUsd })).content.text.split("\n").at(-1);
  assert.equal(line(2.504, 2.5), "Budget: stopped at $2.504, over the $2.500 budget.");
  assert.equal(line(0.1430238, 0.005), "Budget: stopped at $0.143, over the $0.005 budget.");
  assert.equal(line(0.1 + 0.2, 0.3), "PR: none", "float noise is not over the budget");
});
