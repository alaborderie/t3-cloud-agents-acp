// @ts-check
// A per-agent cost budget from the config or the brief, checked over the agent's whole life.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { after, before, test } from "node:test";

import { loadConfig, parseBrief } from "../src/config.mjs";
import { startFakeBackstage } from "./fake-backstage.mjs";

const MAIN = new URL("../src/main.mjs", import.meta.url).pathname;
const SANDBOX = "alaborderie/cloud-agent-runner-sandbox";

/** @type {Awaited<ReturnType<typeof startFakeBackstage>>} */
let fake;
let tmp = "";

before(async () => {
  fake = await startFakeBackstage({ paceMs: 20 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-agent-acp-budget-"));
  fs.writeFileSync(path.join(tmp, "token"), `${fake.token}\n`);
});

after(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** @param {Record<string, unknown>} [overrides] */
function writeConfig(overrides = {}) {
  const file = path.join(tmp, `config-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      backstageUrl: fake.url,
      tokenFile: path.join(tmp, "token"),
      stateDir: fs.mkdtempSync(path.join(tmp, "state-")),
      repo: SANDBOX,
      base: "main",
      ...overrides,
    }),
  );
  return file;
}

/** @param {string} configFile */
function startBridge(configFile) {
  const child = spawn(process.execPath, [MAIN, "--config", configFile], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  /** @type {any[]} */
  const updates = [];
  /** @type {Map<number, (message: any) => void>} */
  const waiters = new Map();
  let nextId = 1;
  const send = (/** @type {any} */ message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "session/update") updates.push(message.params.update);
    else if (message.id !== undefined) waiters.get(message.id)?.(message);
  });
  return {
    updates,
    stderr: () => stderr,
    /** @param {string} method @param {any} params @returns {Promise<any>} */
    request(method, params) {
      const id = nextId++;
      send({ id, method, params });
      return new Promise((resolve, reject) =>
        waiters.set(id, (message) => (message.error ? reject(new Error(message.error.message)) : resolve(message.result))),
      );
    },
    /** @param {() => boolean} predicate */
    until(predicate) {
      return new Promise((resolve) => {
        const timer = setInterval(() => predicate() && (clearInterval(timer), resolve(undefined)), 20);
      });
    },
    async open() {
      await this.request("initialize", { protocolVersion: 1 });
      return /** @type {string} */ ((await this.request("session/new", { cwd: tmp })).sessionId);
    },
    stop: () => new Promise((resolve) => (child.once("exit", resolve), child.stdin.end())),
  };
}

/** @param {string} text */
const prompt = (text) => [{ type: "text", text: `<user_request>\n${text}\n</user_request>` }];

/** @param {any[]} updates */
const messageText = (updates) =>
  updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");

/** @param {string} agentId */
const posts = (agentId) =>
  fake.requests.filter((r) => r.method === "POST" && r.path.includes(`/agents/${agentId}`));

/** @param {any[]} updates */
const agentIdOf = (updates) =>
  /** @type {string} */ (updates.map((u) => u.content?.text?.match(/Cloud agent (ag_\d+) created/)?.[1]).find(Boolean));

test("the config maxCostUsd applies to a new agent, and the budget covers follow-up messages", async (t) => {
  const bridge = startBridge(writeConfig({ maxCostUsd: 0.2 }));
  t.after(bridge.stop);
  const sessionId = await bridge.open();
  await bridge.request("session/set_model", { sessionId, modelId: "opus" });
  const first = await bridge.request("session/prompt", { sessionId, prompt: prompt("scenario: success\nWrite hello") });
  assert.deepEqual(first, { stopReason: "end_turn" }, "the first run costs less than the budget");
  const agentId = agentIdOf(bridge.updates);
  assert.deepEqual(posts(agentId), [], "no stop under budget");
  assert.doesNotMatch(messageText(bridge.updates), /Budget:/);

  const second = await bridge.request("session/prompt", { sessionId, prompt: prompt("Also add a newline") });
  assert.deepEqual(second, { stopReason: "cancelled" }, "the follow-up crosses the budget and is stopped");
  assert.deepEqual(
    posts(agentId).map((r) => r.path),
    [`/api/cloud-agents/agents/${agentId}/messages`, `/api/cloud-agents/agents/${agentId}/stop`],
  );
  assert.match(messageText(bridge.updates), /^Budget: stopped at \$0\.29, over the \$0\.20 budget\.$/m);
});

test("a brief budget wins over the config, is removed from the brief, and stops the agent over budget", async (t) => {
  const bridge = startBridge(writeConfig({ maxCostUsd: 100 }));
  t.after(bridge.stop);
  const sessionId = await bridge.open();
  await bridge.request("session/set_model", { sessionId, modelId: "opus" });
  const result = await bridge.request("session/prompt", {
    sessionId,
    prompt: prompt("repo: someone/else\nbudget: 0.10\nscenario: success\nWrite hello"),
  });
  assert.deepEqual(result, { stopReason: "cancelled" });
  const create = fake.requests.find((r) => r.method === "POST" && r.path === "/api/cloud-agents/agents" && r.body.repo === "someone/else");
  assert.ok(create);
  assert.equal(create.body.prompt, "scenario: success\nWrite hello");
  const agentId = agentIdOf(bridge.updates);
  assert.deepEqual(posts(agentId).map((r) => r.path), [`/api/cloud-agents/agents/${agentId}/stop`]);
  assert.match(messageText(bridge.updates), /^Budget: stopped at \$0\.14, over the \$0\.10 budget\.$/m);
});

test("parseBrief reads budget as a number and loadConfig leaves the budget unset by default", () => {
  assert.deepEqual(parseBrief("repo: o/r\nbase: dev\nbranch: feat/x\nbudget: 2.50\nDo it"), {
    prompt: "Do it",
    repo: "o/r",
    base: "dev",
    branch: "feat/x",
    budget: 2.5,
  });
  const file = path.join(tmp, "default-config.json");
  fs.writeFileSync(file, JSON.stringify({ backstageUrl: "https://backstage.example", token: "cat_x" }));
  assert.equal(loadConfig(["--config", file], {}).maxCostUsd, null);
  const budgetFile = path.join(tmp, "budget-config.json");
  fs.writeFileSync(budgetFile, JSON.stringify({ backstageUrl: "https://backstage.example", token: "cat_x", maxCostUsd: 2.5 }));
  assert.equal(loadConfig(["--config", budgetFile], {}).maxCostUsd, 2.5);
});
