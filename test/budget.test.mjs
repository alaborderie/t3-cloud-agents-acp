// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createBridge } from "../src/bridge.mjs";
import { loadConfig, parseBrief } from "../src/config.mjs";

/** @param {string} text */
const BRIEF = (text) => [{ type: "text", text: `<user_request>\n${text}\n</user_request>` }];

const messageText = (/** @type {any[]} */ updates) =>
  updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");

const env = (/** @type {number} */ seq, /** @type {string} */ runId, /** @type {any} */ event) => ({ seq, runId, event });

/** @param {any} config @param {any} client */
async function bridgeWith(config, client) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
  /** @type {any[]} */
  const updates = [];
  const acp = {
    notify: (/** @type {string} */ method, /** @type {any} */ params) => {
      if (method === "session/update") updates.push(params.update);
    },
    request: async () => ({ action: "cancel" }),
  };
  const bridge = createBridge({
    config: {
      backstageUrl: "",
      token: "",
      stateDir,
      repo: "o/r",
      base: "main",
      defaultModel: "flash",
      models: [{ id: "flash", name: "Flash", tier: "flash" }],
      maxCostUsd: null,
      ...config,
    },
    client,
    acp: () => /** @type {any} */ (acp),
  });
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  return {
    bridge,
    sessionId,
    updates,
    stateDir,
    cleanup: () => fs.rmSync(stateDir, { recursive: true, force: true }),
  };
}

test("the config's maxCostUsd defaults to no budget and the brief's budget line is parsed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-config-"));
  try {
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://127.0.0.1:1", token: "cat_x" }));
    assert.equal(loadConfig(["--config", file], {}).maxCostUsd, null);

    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://127.0.0.1:1", token: "cat_x", maxCostUsd: 2.5 }));
    assert.equal(loadConfig(["--config", file], {}).maxCostUsd, 2.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const brief = parseBrief("repo: someone/else\nbudget: 2.50\nbase: develop\nDo it");
  assert.deepEqual(brief, { prompt: "Do it", repo: "someone/else", budget: 2.5, base: "develop" });
  assert.equal(parseBrief("No header").budget, undefined);
});

test("a config budget stops the agent when usage goes over it and the final message gives the amounts", async (t) => {
  let stopped = false;
  /** @type {(() => void) | null} */
  let release = null;
  const stoppedPromise = new Promise((resolve) => (release = () => resolve(undefined)));
  /** @type {string[]} */
  const stops = [];
  const agent = () => ({ id: "ag_budget", status: stopped ? "stopped" : "running" });
  const client = {
    createAgent: async () => agent(),
    getAgent: async () => agent(),
    stop: async (/** @type {string} */ id) => {
      stops.push(id);
      stopped = true;
      release?.();
    },
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial" });
      yield env(2, "run-1", { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 3.12 });
      if (!stopped) await stoppedPromise;
      yield env(3, "run-1", { type: "run.finished", status: "cancelled", branch: "cloud-agent/budget", pr_url: null, error: null });
      yield env(4, "run-1", { type: "agent.status", status: "stopped" });
    },
  };
  const b = await bridgeWith({ maxCostUsd: 2.5 }, client);
  t.after(b.cleanup);
  const result = await b.bridge.onRequest("session/prompt", { sessionId: b.sessionId, prompt: BRIEF("Do it") });
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.deepEqual(stops, ["ag_budget"]);
  const final = messageText(b.updates);
  assert.match(final, /^Cloud agent ag_budget stopped\./);
  assert.ok(final.split("\n").includes("Budget: stopped at $3.12, over the $2.50 budget."), final);
});

test("a brief budget wins over the config budget", async () => {
  let stopped = false;
  /** @type {string[]} */
  const stops = [];
  const agent = () => ({ id: "ag_budget", status: stopped ? "stopped" : "succeeded" });
  const client = {
    createAgent: async () => ({ id: "ag_budget", status: "queued" }),
    getAgent: async () => agent(),
    stop: async (/** @type {string} */ id) => {
      stops.push(id);
      stopped = true;
    },
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial" });
      yield env(2, "run-1", { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 3 });
      yield env(3, "run-1", { type: "run.finished", status: "succeeded", branch: "cloud-agent/budget", pr_url: null, error: null });
      yield env(4, "run-1", { type: "agent.status", status: "succeeded" });
    },
  };
  const b = await bridgeWith({ maxCostUsd: 1 }, client);
  try {
    const result = await b.bridge.onRequest("session/prompt", {
      sessionId: b.sessionId,
      prompt: BRIEF("budget: 5.00\nDo it"),
    });
    assert.deepEqual(result, { stopReason: "end_turn" });
    assert.deepEqual(stops, []);
    assert.doesNotMatch(messageText(b.updates), /Budget:/);
  } finally {
    b.cleanup();
  }
});

test("the budget covers the agent's whole life across a follow-up message", async () => {
  let phase = 1;
  let stopped = false;
  /** @type {(() => void) | null} */
  let release = null;
  const stoppedPromise = new Promise((resolve) => (release = () => resolve(undefined)));
  /** @type {string[]} */
  const stops = [];
  const status = () => (phase === 1 ? "succeeded" : stopped ? "stopped" : "running");
  const agent = () => ({ id: "ag_budget", status: status() });
  const client = {
    createAgent: async () => ({ id: "ag_budget", status: "queued" }),
    getAgent: async () => agent(),
    message: async () => {
      phase = 2;
      return agent();
    },
    stop: async (/** @type {string} */ id) => {
      stops.push(id);
      stopped = true;
      release?.();
    },
    events: async function* () {
      if (phase === 1) {
        yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial" });
        yield env(2, "run-1", { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 1.5 });
        yield env(3, "run-1", { type: "run.finished", status: "succeeded", branch: "cloud-agent/budget", pr_url: null, error: null });
        yield env(4, "run-1", { type: "agent.status", status: "succeeded" });
        return;
      }
      yield env(5, "run-2", { type: "agent.run_started", runId: "run-2", reason: "message" });
      yield env(6, "run-2", { type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: 1.62 });
      if (!stopped) await stoppedPromise;
      yield env(7, "run-2", { type: "run.finished", status: "cancelled", branch: "cloud-agent/budget", pr_url: null, error: null });
      yield env(8, "run-2", { type: "agent.status", status: "stopped" });
    },
  };
  const b = await bridgeWith({ maxCostUsd: 2.5 }, client);
  try {
    assert.deepEqual(await b.bridge.onRequest("session/prompt", { sessionId: b.sessionId, prompt: BRIEF("First") }), { stopReason: "end_turn" });
    assert.deepEqual(stops, []);
    assert.doesNotMatch(messageText(b.updates), /Budget:/);
    assert.deepEqual(await b.bridge.onRequest("session/prompt", { sessionId: b.sessionId, prompt: BRIEF("Follow up") }), { stopReason: "cancelled" });
    assert.deepEqual(stops, ["ag_budget"]);
    assert.match(messageText(b.updates), /Budget: stopped at \$3\.12, over the \$2\.50 budget\./);
  } finally {
    b.cleanup();
  }
});
