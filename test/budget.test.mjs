// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";
import { loadConfig } from "../src/config.mjs";

/**
 * @typedef {{ type: string, [key: string]: any }} Event
 * @typedef {"503" | "ignored" | "hangs"} StopFault
 * @typedef {{ method: string, args: any[] }} Call
 */

const STOPPED_LINE = "Budget: stopped at $3.12, over the $2.50 budget.";
const RESUME = "Continue where you left off.";
const TERMINAL = new Set(["succeeded", "failed", "stopped"]);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-budget-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tempDir = () => fs.mkdtempSync(path.join(root, "s-"));

/** @param {number} usd @returns {Event} */
const cost = (usd) => ({ type: "usage", input_tokens: 10, output_tokens: 5, cost_usd: usd });
/** @param {string} text @returns {Event} */
const says = (text) => ({ type: "assistant.message", text, parent_call_id: null });
/** @param {string} status @returns {Event[]} */
const ends = (status) => [
  { type: "run.finished", status: status === "stopped" ? "cancelled" : status, branch: "cloud-agent/1", pr_url: null, error: null },
  { type: "agent.status", status },
];

/**
 * @param {{ runs: Event[][], stopFaults?: StopFault[] }} options
 */
function backstage({ runs, stopFaults = [] }) {
  /** @type {Call[]} */
  const calls = [];
  /** @type {{ seq: number, runId: string, event: Event }[]} */
  const log = [];
  let status = "queued";
  let run = 0;
  /** @type {Event[]} */
  let script = [];
  const publish = (/** @type {Event} */ event) => {
    log.push({ seq: log.length + 1, runId: `run-${run}`, event });
    if (event.type === "agent.status") status = event.status;
  };
  const startRun = (/** @type {string} */ reason) => {
    script = [...(runs[run++] ?? [])];
    status = "running";
    publish({ type: "agent.run_started", runId: `run-${run}`, reason });
  };
  const view = () => ({
    id: "ag_1",
    status,
    branch: "cloud-agent/1",
    openQuestions: status === "needs_input" ? [{ questionId: "q1", runId: `run-${run}`, question: "Go on?", options: ["yes", "no"] }] : [],
  });
  const client = {
    createAgent: async (/** @type {any} */ request) => {
      calls.push({ method: "create", args: [request] });
      startRun("initial");
      return view();
    },
    getAgent: async () => view(),
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      calls.push({ method: "reply", args: [questionId, answer] });
      startRun("reply");
    },
    message: async (/** @type {string} */ id, /** @type {string} */ text) => {
      calls.push({ method: "message", args: [text] });
      startRun("message");
    },
    stop: async () => {
      calls.push({ method: "stop", args: [] });
      const fault = stopFaults.shift();
      if (fault === "503") throw new BackstageError("POST", "/agents/ag_1/stop", 503, "upstream reset");
      if (fault === "hangs") return new Promise(() => {});
      if (fault === "ignored" || TERMINAL.has(status)) return;
      script = [];
      for (const event of ends("stopped")) publish(event);
    },
    /** @param {string} id @param {number} cursor @param {AbortSignal} signal */
    async *events(id, cursor, signal) {
      for (;;) {
        const next = log.find((e) => e.seq > cursor);
        if (next) {
          cursor = next.seq;
          yield next;
          if (TERMINAL.has(next.event.status)) return;
        } else if (script.length > 0) {
          publish(/** @type {Event} */ (script.shift()));
        } else if (TERMINAL.has(status)) {
          return;
        } else {
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
      }
    },
  };
  return {
    client,
    calls,
    /** @param {string} method */
    sent: (method) => calls.filter((c) => c.method === method),
    finishUnwatched: () => {
      for (const event of script.splice(0)) publish(event);
    },
  };
}

/**
 * @param {import("node:test").TestContext} t @param {ReturnType<typeof backstage>} api
 * @param {{ maxCostUsd?: number | null, stateDir?: string }} [options]
 */
function t3(t, api, { maxCostUsd = null, stateDir = tempDir() } = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const questions = [];
  const bridge = createBridge({
    config: { backstageUrl: "", token: "", stateDir, repo: "o/r", base: "main", maxCostUsd, defaultModel: "flash", models: [{ id: "flash", name: "Flash", tier: "flash" }] },
    client: /** @type {any} */ (api.client),
    acp: () =>
      /** @type {any} */ ({
        notify: (/** @type {string} */ method, /** @type {any} */ params) => updates.push(params.update),
        request: async (/** @type {string} */ method, /** @type {any} */ params) => {
          questions.push(params);
          return { action: "accept", content: { q1: "yes" } };
        },
      }),
  });
  const textOf = (/** @type {string} */ kind) => updates.filter((u) => u.sessionUpdate === kind).map((u) => u.content.text);
  return {
    bridge,
    stateDir,
    questions,
    newSession: async () => /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir })).sessionId,
    /** @param {string} sessionId @param {string} text */
    start: (sessionId, text) =>
      /** @type {Promise<any>} */ (bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: `<user_request>\n${text}\n</user_request>` }] })),
    /** @param {string} sessionId @param {string} text */
    async turn(sessionId, text) {
      let settled = false;
      const turn = this.start(sessionId, text).finally(() => (settled = true));
      turn.catch(() => {});
      for (let i = 0; i < 500 && !settled; i++) {
        await tick();
        t.mock.timers.runAll();
      }
      if (!settled) assert.fail(`the turn never settled; Backstage got ${api.calls.map((c) => c.method).join(", ")}`);
      return turn;
    },
    notes: () => textOf("agent_thought_chunk").join(""),
    messages: () => textOf("agent_message_chunk"),
    /** @returns {string[]} */
    finalLines: () => (textOf("agent_message_chunk").at(-1) ?? "").split("\n"),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** @param {() => boolean} condition */
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await tick();
  assert.ok(condition(), "the expected call never came");
}

const overspends = () => [cost(1.5), cost(1.62), says("still working"), cost(1), ...ends("succeeded")];

test("the config budget stops the agent once and the final message ends with the Budget line", async (t) => {
  const api = backstage({ runs: [overspends()] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  const result = await ui.turn(await ui.newSession(), "Do it");
  assert.deepEqual(result, { stopReason: "cancelled" });
  assert.equal(api.sent("stop").length, 1);
  assert.equal(ui.finalLines()[0], "Cloud agent ag_1 stopped.");
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
});

test("the cost spent while the stop is on its way counts in the final message", async (t) => {
  const api = backstage({ runs: [[cost(2.6), cost(0.52), ...ends("stopped")]], stopFaults: ["ignored"] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  await ui.turn(await ui.newSession(), "Do it");
  assert.equal(api.sent("stop").length, 1, "each further cost event does not send another stop");
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
});

test("the brief's budget wins over a higher config budget", async (t) => {
  const api = backstage({ runs: [overspends()] });
  const ui = t3(t, api, { maxCostUsd: 100 });
  await ui.turn(await ui.newSession(), "repo: a/b\nBudget: 2.50\nbranch: feat/x\nDo it\nbudget: tight");
  const { prompt, title, repo, branch } = api.sent("create")[0].args[0];
  assert.deepEqual({ prompt, title, repo, branch }, { prompt: "Do it\nbudget: tight", title: "Do it", repo: "a/b", branch: "feat/x" }, "only the header line is removed");
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
});

test("the brief's budget wins over a lower config budget", async (t) => {
  const api = backstage({ runs: [overspends()] });
  const ui = t3(t, api, { maxCostUsd: 1 });
  const result = await ui.turn(await ui.newSession(), "budget: 100\r\nDo it");
  assert.equal(api.sent("create")[0].args[0].prompt, "Do it");
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(api.sent("stop").length, 0);
});

test("without a budget the same spend neither stops the agent nor shows a Budget line", async (t) => {
  const api = backstage({ runs: [overspends()] });
  const ui = t3(t, api);
  assert.deepEqual(await ui.turn(await ui.newSession(), "Do it"), { stopReason: "end_turn" });
  assert.equal(api.sent("stop").length, 0);
  assert.equal(ui.finalLines()[0], "Cloud agent ag_1 succeeded.");
  assert.doesNotMatch(ui.messages().join("\n"), /Budget/);
});

test("spending exactly the budget does not stop the agent; one more cent does", async (t) => {
  const api = backstage({ runs: [[cost(0.1), cost(0.1), cost(0.1), ...ends("succeeded")], [cost(0.01), says("more"), ...ends("succeeded")]] });
  const ui = t3(t, api, { maxCostUsd: 0.3 });
  const sessionId = await ui.newSession();
  assert.deepEqual(await ui.turn(sessionId, "Do it"), { stopReason: "end_turn" });
  assert.equal(api.sent("stop").length, 0);
  assert.doesNotMatch(ui.messages().join("\n"), /Budget/);

  assert.deepEqual(await ui.turn(sessionId, "And this"), { stopReason: "cancelled" });
  assert.equal(api.sent("stop").length, 1);
  assert.equal(ui.finalLines().at(-1), "Budget: stopped at $0.31, over the $0.30 budget.");
});

test("amounts that round to the same cents get more decimals", async (t) => {
  const api = backstage({ runs: [[cost(2.504), says("more"), ...ends("succeeded")]] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  await ui.turn(await ui.newSession(), "Do it");
  assert.equal(ui.finalLines().at(-1), "Budget: stopped at $2.504, over the $2.500 budget.");
});

test("the budget covers follow-ups, and an agent over it gets no more messages", async (t) => {
  const api = backstage({ runs: [[cost(1.5), ...ends("succeeded")], [cost(1.62), says("more"), ...ends("succeeded")]] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  const sessionId = await ui.newSession();
  assert.deepEqual(await ui.turn(sessionId, "Do it"), { stopReason: "end_turn" });
  assert.deepEqual(await ui.turn(sessionId, "And this"), { stopReason: "cancelled" });
  assert.equal(api.sent("stop").length, 1);
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);

  const shown = ui.messages().length;
  assert.deepEqual(await ui.turn(sessionId, "One more thing"), { stopReason: "cancelled" });
  assert.deepEqual(api.sent("message").map((c) => c.args[0]), ["And this"]);
  assert.match(ui.notes(), /over its budget, so this message was not sent/);
  assert.equal(ui.messages().length, shown + 1);
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
  assert.equal(api.sent("stop").length, 1, "a stopped agent is not stopped again");
});

for (const { name, text, unwatched } of [
  { name: "the run still going", text: RESUME, unwatched: false },
  { name: "the run waiting on a question by then", text: RESUME, unwatched: true },
  { name: "the user writing instead of T3 resuming", text: "yes", unwatched: true },
]) {
  test(`a restart between the crossing cost and its stop still stops the agent, with ${name}`, async (t) => {
    const api = backstage({ runs: [[cost(3.12), ...ends("needs_input")]], stopFaults: ["hangs"] });
    const first = t3(t, api, { maxCostUsd: 2.5 });
    const sessionId = await first.newSession();
    void first.start(sessionId, "Do it");
    await until(() => api.sent("stop").length === 1);
    if (unwatched) api.finishUnwatched();

    const second = t3(t, api, { maxCostUsd: null, stateDir: first.stateDir });
    await second.bridge.onRequest("session/load", { sessionId, cwd: first.stateDir });
    assert.deepEqual(await second.turn(sessionId, text), { stopReason: "cancelled" });
    assert.ok(api.sent("stop").length > 1, "the new bridge posts the stop");
    assert.equal(second.questions.length, 0);
    assert.deepEqual([...api.sent("reply"), ...api.sent("message")], []);
    assert.equal(/was not sent/.test(second.notes()), text !== RESUME, "only a user's own message gets the note");
    assert.equal(second.finalLines().at(-1), STOPPED_LINE);
  });
}

test("a stop that fails with 503 is retried until it lands", async (t) => {
  const api = backstage({ runs: [[cost(3.12), says("more"), ...ends("succeeded")]], stopFaults: ["503", "503", "503"] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  assert.deepEqual(await ui.turn(await ui.newSession(), "Do it"), { stopReason: "cancelled" });
  assert.equal(api.sent("stop").length, 4);
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
});

for (const { name, stopFaults } of [
  { name: "is stopped again", stopFaults: /** @type {StopFault[]} */ (["ignored"]) },
  { name: "is stopped again even when that stop first fails", stopFaults: /** @type {StopFault[]} */ (["ignored", "503"]) },
]) {
  test(`an over-budget run that ends needs_input despite the stop asks nothing and ${name}`, async (t) => {
    const api = backstage({ runs: [[cost(3.12), ...ends("needs_input")]], stopFaults: [...stopFaults] });
    const ui = t3(t, api, { maxCostUsd: 2.5 });
    assert.deepEqual(await ui.turn(await ui.newSession(), "Do it"), { stopReason: "cancelled" });
    assert.equal(ui.questions.length, 0);
    assert.equal(api.sent("reply").length, 0);
    assert.equal(api.sent("stop").length, stopFaults.length + 1);
    assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
  });
}

test("a run within its budget still asks its question", async (t) => {
  const api = backstage({ runs: [[cost(1.5), ...ends("needs_input")], [cost(1), ...ends("succeeded")]] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  assert.deepEqual(await ui.turn(await ui.newSession(), "Do it"), { stopReason: "end_turn" });
  assert.equal(ui.questions.length, 1);
  assert.deepEqual(api.sent("reply").map((c) => c.args), [["q1", "yes"]]);
});

test("a run that succeeds before the stop lands says what it spent, not that it was stopped", async (t) => {
  const api = backstage({ runs: [[cost(3.12), ...ends("succeeded")]], stopFaults: ["ignored"] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  assert.deepEqual(await ui.turn(await ui.newSession(), "Do it"), { stopReason: "end_turn" });
  assert.equal(ui.finalLines()[0], "Cloud agent ag_1 succeeded.");
  assert.equal(ui.finalLines().at(-1), "Budget: spent $3.12, over the $2.50 budget.");
});

for (const value of ["abc", "0", "-1", "$2.50", "2.50 USD", "2,50", "Infinity", ""]) {
  test(`a brief with "budget: ${value}" is rejected and creates no agent`, async (t) => {
    const api = backstage({ runs: [[...ends("succeeded")]] });
    const ui = t3(t, api, { maxCostUsd: 2.5 });
    await assert.rejects(ui.turn(await ui.newSession(), `repo: a/b\nbudget: ${value}\nDo it`), (/** @type {Error} */ error) => {
      assert.match(error.message, /budget in the brief/);
      assert.ok(error.message.includes(`"${value}"`), error.message);
      return true;
    });
    assert.deepEqual(api.calls, []);
  });
}

test("loadConfig reads maxCostUsd, defaults to no budget, and refuses anything but a positive number", () => {
  const load = (/** @type {object} */ fields) => {
    const file = path.join(tempDir(), "config.json");
    fs.writeFileSync(file, JSON.stringify({ backstageUrl: "http://b", token: "cat_x", ...fields }));
    return loadConfig(["--config", file], {}).maxCostUsd;
  };
  assert.equal(load({ maxCostUsd: 2.5 }), 2.5);
  assert.equal(load({}), null);
  assert.equal(load({ maxCostUsd: null }), null);
  for (const [value, shown] of /** @type {const} */ ([["2.50", /maxCostUsd.*"2\.50"/], [0, /maxCostUsd.* 0:/], [-1, /maxCostUsd.* -1:/], [true, /maxCostUsd.* true:/]])) {
    assert.throws(() => load({ maxCostUsd: value }), shown);
  }
});

test("a follow-up after Stop follows the new run, though the stream first replays the old stopped event", async (t) => {
  const api = backstage({ runs: [[says("first run")], [says("second run"), cost(3.12), says("too much"), ...ends("succeeded")]] });
  const ui = t3(t, api, { maxCostUsd: 2.5 });
  const sessionId = await ui.newSession();
  const turn = ui.start(sessionId, "Do it");
  await until(() => ui.messages().join("").includes("first run"));
  ui.bridge.onNotification("session/cancel", { sessionId });
  assert.deepEqual(await turn, { stopReason: "cancelled" });

  assert.deepEqual(await ui.turn(sessionId, "Try again"), { stopReason: "cancelled" });
  assert.deepEqual(ui.messages().map((m) => m.split("\n")[0]), ["first run", "second run", "Cloud agent ag_1 stopped."]);
  assert.equal(api.sent("stop").length, 2, "the user's stop, then the budget's");
  assert.equal(ui.finalLines().at(-1), STOPPED_LINE);
});
