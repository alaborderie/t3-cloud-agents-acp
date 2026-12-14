// @ts-check
// Cost budgets from the config file and from a brief's `budget:` header.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";

const AGENT = "ag_budget";
const BRANCH = "cloud-agent/budget";

/**
 * A Backstage fake whose runs charge the given USD costs in order: one for the initial run
 * and one for each follow-up message. A run ends as succeeded unless the bridge stops it.
 * @param {{ costs: number[] }} options
 */
function costClient({ costs }) {
  let status = "queued";
  let seq = 0;
  let runNumber = 0;
  let runId = "run-0";
  let costIndex = 0;
  /** @type {{ seq: number, runId: string, event: any }[]} */
  const log = [];
  /** @type {string[]} */
  const stops = [];
  /** @type {{ id: string, text: string }[]} */
  const messages = [];
  /** @type {any} */
  let createRequest = null;

  /** @param {any} event */
  const push = (event) => log.push({ seq: ++seq, runId, event });

  /** @param {string} reason */
  function startRun(reason) {
    runNumber += 1;
    runId = `run-${runNumber}`;
    const cost = costs[costIndex++] ?? 0;
    status = "running";
    push({ type: "agent.run_started", runId, reason });
    push({ type: "agent.status", status: "running" });
    if (cost > 0) push({ type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: cost });
  }

  startRun("initial");

  return {
    stops,
    messages,
    get createRequest() {
      return createRequest;
    },
    client: {
      /** @param {any} request */
      createAgent: async (request) => {
        createRequest = request;
        return { id: AGENT, status: "queued" };
      },
      getAgent: async () => ({ id: AGENT, status, branch: BRANCH }),
      /** @param {string} id */
      stop: async (id) => {
        stops.push(id);
        if (status === "running") {
          status = "stopped";
          push({ type: "run.finished", status: "cancelled", branch: BRANCH, pr_url: null, error: "stopped by budget" });
          push({ type: "agent.status", status: "stopped" });
        }
        return null;
      },
      /**
       * @param {string} id
       * @param {string} text
       */
      message: async (id, text) => {
        messages.push({ id, text });
        startRun("message");
        return null;
      },
      /**
       * @param {string} id
       * @param {number} after
       */
      events: async function* (id, after) {
        for (;;) {
          const next = log.find((e) => e.seq > after);
          if (next) {
            after = next.seq;
            if (next.event.type === "agent.status") status = next.event.status;
            yield next;
            continue;
          }
          const finished = log.some((e) => e.runId === runId && e.event.type === "run.finished");
          if (status === "running" && !finished) {
            push({ type: "run.finished", status: "succeeded", branch: BRANCH, pr_url: null, error: null });
            push({ type: "agent.status", status: "succeeded" });
            continue;
          }
          return;
        }
      },
    },
  };
}

/**
 * @param {any} client
 * @param {{ maxCostUsd?: number | null, stateDir?: string }} [config]
 */
function makeBridge(client, config = {}) {
  const stateDir = config.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  /** @type {any[]} */
  const updates = [];
  const acp = {
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method */
    request(method) {
      if (method !== "elicitation/create") throw new Error(`unexpected ACP request ${method}`);
      return Promise.resolve({ action: "cancel" });
    },
  };
  const bridge = createBridge({
    config: {
      backstageUrl: "",
      token: "cat_test",
      stateDir,
      repo: "o/r",
      base: "main",
      defaultModel: "flash",
      models: [{ id: "flash", name: "Flash", tier: "flash" }],
      maxCostUsd: config.maxCostUsd ?? null,
    },
    client: /** @type {any} */ (client),
    acp: () => /** @type {any} */ (acp),
  });
  return { bridge, updates, stateDir };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");

/** @param {any[]} updates */
const finalText = (updates) => updates.filter((u) => u.sessionUpdate === "agent_message_chunk").at(-1)?.content.text ?? "";

/** @param {string} text */
const prompt = (text) => [{ type: "text", text: `<user_request>\n${text}\n</user_request>` }];

test("maxCostUsd is optional in the config, and the brief accepts a budget header", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, "config.json");
  const base = { backstageUrl: "http://127.0.0.1:1", token: "cat_test" };

  fs.writeFileSync(configFile, JSON.stringify(base));
  assert.equal(loadConfig(["--config", configFile], {}).maxCostUsd, null);

  fs.writeFileSync(configFile, JSON.stringify({ ...base, maxCostUsd: 2.5 }));
  assert.equal(loadConfig(["--config", configFile], {}).maxCostUsd, 2.5);

  assert.deepEqual(parseBrief("repo: a/b\nbase: main\nbranch: feat/x\nbudget: 2.50\nDo it"), {
    prompt: "Do it",
    repo: "a/b",
    base: "main",
    branch: "feat/x",
    budget: 2.5,
  });
  assert.throws(() => parseBrief("budget: lots\nDo it"), /Invalid budget/);
  assert.throws(() => parseBrief("budget: -1\nDo it"), /Invalid budget/);
});

test("the config's maxCostUsd stops an agent when its running cost goes over", async (t) => {
  const fake = costClient({ costs: [0.3] });
  const { bridge, updates, stateDir } = makeBridge(fake.client, { maxCostUsd: 0.15 });
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Do it") });

  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(fake.stops, [AGENT], "the cloud agent is stopped once, when the cost crosses the budget");
  assert.match(finalText(updates), /^Cloud agent ag_budget stopped\./);
  assert.equal(
    finalText(updates).split("\n").at(-1),
    "Budget: stopped at $0.30, over the $0.15 budget.",
    "the final message has the exact cost and budget",
  );
});

test("a brief's budget line wins over maxCostUsd in both directions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-brief-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const lower = costClient({ costs: [0.3] });
  const first = makeBridge(lower.client, { maxCostUsd: 100, stateDir: path.join(dir, "one") });
  const firstSession = /** @type {string} */ (/** @type {any} */ (await first.bridge.onRequest("session/new", { cwd: dir })).sessionId);
  await first.bridge.onRequest("session/prompt", { sessionId: firstSession, prompt: prompt("budget: 0.15\nDo it") });
  assert.equal(lower.createRequest.prompt, "Do it", "the budget header is removed from the brief");
  assert.deepEqual(lower.stops, [AGENT]);
  assert.match(finalText(first.updates), /Budget: stopped at \$0\.30, over the \$0\.15 budget\./);

  const higher = costClient({ costs: [0.3] });
  const second = makeBridge(higher.client, { maxCostUsd: 0.1, stateDir: path.join(dir, "two") });
  const secondSession = /** @type {string} */ (/** @type {any} */ (await second.bridge.onRequest("session/new", { cwd: dir })).sessionId);
  const result = await second.bridge.onRequest("session/prompt", { sessionId: secondSession, prompt: prompt("budget: 1.00\nDo it") });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(higher.stops, []);
  assert.doesNotMatch(finalText(second.updates), /Budget:/);
});

test("a budget covers follow-up runs and accumulates the running cost", async (t) => {
  const fake = costClient({ costs: [0.15, 0.1] });
  const { bridge, updates, stateDir } = makeBridge(fake.client, { maxCostUsd: 0.2 });
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));

  const first = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("First") });
  assert.deepEqual(first, { stopReason: "end_turn" });
  assert.deepEqual(fake.stops, []);
  assert.doesNotMatch(messageText(updates), /Budget:/);

  const second = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Follow up") });
  assert.deepEqual(second, { stopReason: "cancelled" });
  assert.deepEqual(fake.messages, [{ id: AGENT, text: "Follow up" }]);
  assert.deepEqual(fake.stops, [AGENT], "the follow-up run crosses the budget and stops the agent");
  assert.equal(finalText(updates).split("\n").at(-1), "Budget: stopped at $0.25, over the $0.20 budget.");
  assert.equal(messageText(updates).match(/Budget:/g)?.length, 1, "the earlier run did not report a budget stop");
});

test("a budget is saved with the session and still applies after session/load", async (t) => {
  const fake = costClient({ costs: [0.1, 0.15] });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-load-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const first = makeBridge(fake.client, { maxCostUsd: 0.2, stateDir });
  const { sessionId } = /** @type {any} */ (await first.bridge.onRequest("session/new", { cwd: stateDir }));
  assert.deepEqual(await first.bridge.onRequest("session/prompt", { sessionId, prompt: prompt("First") }), { stopReason: "end_turn" });

  const second = makeBridge(fake.client, { maxCostUsd: 100, stateDir });
  await second.bridge.onRequest("session/load", { sessionId, cwd: stateDir, mcpServers: [] });
  const result = await second.bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Follow up") });
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(fake.stops, [AGENT]);
  assert.equal(finalText(second.updates).split("\n").at(-1), "Budget: stopped at $0.25, over the $0.20 budget.");
});

test("there is no budget by default, so a costly agent keeps running", async (t) => {
  const fake = costClient({ costs: [5] });
  const { bridge, updates, stateDir } = makeBridge(fake.client);
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Do it") });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(fake.stops, []);
  assert.doesNotMatch(finalText(updates), /Budget:/);
});
