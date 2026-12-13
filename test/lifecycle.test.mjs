// @ts-check
// Model test of the turn lifecycle: runs the real bridge through every interleaving of Stop,
// of a stream break, and of a T3 restart, and through a Backstage outage around a question. The fake Backstage turns each client call (and each
// envelope of the event stream, and each T3 question) into a numbered step that the test
// releases one at a time, so every point between two steps is reached exactly once.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

/**
 * @typedef {{ seq: number, runId: string, event: { type: string, [key: string]: any } }} Envelope
 * @typedef {{ name: string, firstRun: Envelope[], afterReply: Envelope[], questions: { questionId: string, runId: string, question: string, options: string[] }[] }} Scenario
 * @typedef {{ sessionUpdate: string, [key: string]: any }} Update
 * @typedef {{ method: string, args: any[], bridge: string, afterCancel: boolean }} Call
 * @typedef {{ label: string, release: () => void }} Pending
 * @typedef {"eof" | "503" | "finish"} BreakMode "finish": a clean end while the agent produces the rest of its run
 * @typedef {"exact" | "overlap"} Resume
 * @typedef {"question" | "lost" | "landed" | "late"} OutageStart what the first failed call was: the read of the
 *   question, or the answer, which never arrived, arrived although its response was a 502, or arrives only after the bridge retries
 * @typedef {{ start: OutageStart, calls: number }} Outage Backstage fails `calls` calls in a row
 * @typedef {{ breakAfter?: number | null, breakMode?: BreakMode, resume?: Resume, outage?: Outage | null }} WorldOptions
 * @typedef {{ value?: any, error?: any, hung?: boolean, dropped?: boolean }} Outcome
 */

const STREAMS = ["claude", "codex", "opencode", "opencode-needs-input", "opencode-cancelled"];
const AGENT_ID = "ag_1";
const ANSWER = "no";
const BRIEF = "Ask before deleting README.md";
// What T3 sends after a restart cut a turn short.
const RESUME = "Continue where you left off. Your last turn was cut short.";
const TERMINAL = new Set(["succeeded", "failed", "stopped"]);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lifecycle-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const stateDir = () => fs.mkdtempSync(path.join(root, `s${++dirs}-`));

/** @param {string} name */
const fixture = (name) =>
  fs
    .readFileSync(new URL(`./fixtures/streams/${name}.jsonl`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

/** @param {any[]} events @param {number} firstSeq @param {string} runId @returns {Envelope[]} */
const wrap = (events, firstSeq, runId) => events.map((event, index) => ({ seq: firstSeq + index, runId, event }));

// The run Backstage starts after the blocking question is answered.
const SECOND_RUN = [
  { type: "agent.run_started", reason: "reply" },
  { type: "agent.status", status: "running" },
  { type: "run.started", harness: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "high", repo: "alaborderie/cloud-agent-runner-sandbox", branch: "test/opencode-20261104-133012" },
  { type: "tool.call", call_id: "call_keep_readme", name: "read", kind: "read", input: { path: "README.md" } },
  { type: "tool.result", call_id: "call_keep_readme", is_error: false, output: "# sandbox\n" },
  { type: "assistant.message", text: "Kept README.md as asked.", parent_call_id: null },
  { type: "run.finished", status: "succeeded", branch: "test/opencode-20261104-133012", pr_url: "https://github.com/alaborderie/cloud-agent-runner-sandbox/pull/9", error: null },
  { type: "agent.status", status: "succeeded" },
];

/** A recorded runner stream wrapped the way the plugin does, plus the run a reply starts. @param {string} name @returns {Scenario} */
function scenario(name) {
  const events = fixture(name);
  const finished = events.at(-1);
  const status = { needs_input: "needs_input", cancelled: "stopped" }[/** @type {string} */ (finished.status)] ?? finished.status;
  const firstRun = wrap([{ type: "agent.run_started", reason: "initial" }, ...events, { type: "agent.status", status }], 1, "run-1");
  const afterReply = status === "needs_input" ? wrap(SECOND_RUN, firstRun.length + 1, "run-2") : [];
  const questions = events
    .filter((e) => e.type === "question" && e.blocking)
    .map((e) => ({ questionId: e.question_id, runId: "run-1", question: e.question, options: e.options.map((/** @type {any} */ o) => o.label) }));
  return { name, firstRun, afterReply, questions };
}

const abortError = () => new DOMException("This operation was aborted", "AbortError");

/** Backstage and T3 around one cloud agent; every call waits until the driver releases it. */
class World {
  /** @param {Scenario} scenario @param {WorldOptions} [options] */
  constructor(scenario, { breakAfter = null, breakMode = "eof", resume = "exact", outage = null } = {}) {
    this.scenario = scenario;
    this.log = [...scenario.firstRun, ...scenario.afterReply];
    this.breakAfter = breakAfter;
    this.breakMode = breakMode;
    this.resume = resume;
    this.outage = outage;
    /** Calls that still fail; null until the outage starts. @type {number | null} */
    this.failing = null;
    /** @type {string[]} answers Backstage accepted, as "<question id>=<answer>" */
    this.accepted = [];
    /** Envelopes the agent has produced so far: the first run, then the reply's run. */
    this.available = scenario.firstRun.length;
    /** Highest seq the stream has delivered; the agent's status follows it. */
    this.visible = 0;
    this.delivered = 0;
    this.connections = 0;
    this.broken = false;
    this.replied = false;
    this.stopped = false;
    this.cancelled = false;
    /** @type {string | null} */
    this.created = null;
    this.bridgeTag = "A";
    /** @type {Pending[]} */
    this.pending = [];
    /** @type {string[]} labels of the steps released so far, in order */
    this.steps = [];
    /** @type {Call[]} */
    this.calls = [];
    /** @type {{ bridge: string, update: Update }[]} */
    this.updates = [];
    /** @type {Set<() => void>} */
    this.waiters = new Set();
  }

  status() {
    let status = "queued";
    for (const e of this.log) if (e.seq <= this.visible && e.event.type === "agent.status") status = e.event.status;
    if (status === "needs_input" && this.replied) status = "running";
    if (this.stopped && !TERMINAL.has(status)) status = "stopped";
    return status;
  }

  agent() {
    const status = this.status();
    return { id: AGENT_ID, status, ...(status === "needs_input" ? { openQuestions: this.scenario.questions } : {}) };
  }

  wake() {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  /** @param {string} method @param {any[]} args */
  record(method, args) {
    this.calls.push({ method, args, bridge: this.bridgeTag, afterCancel: this.cancelled });
  }

  /**
   * One step: settles when the driver releases it, with what `effect` returns then. With a
   * signal it rejects at once on abort, as fetch does.
   * @template T @param {string} label @param {() => T} effect @param {AbortSignal} [signal] @returns {Promise<T>}
   */
  gate(label, effect, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const onAbort = () => reject(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.push({
        label,
        release: () => {
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) return;
          try {
            resolve(effect());
          } catch (error) {
            reject(error);
          }
        },
      });
    });
  }

  /** Throws the ingress's 502 while Backstage is down; `starts` starts the outage. @param {boolean} [starts] */
  reach(starts = false) {
    if (starts && this.outage && this.failing === null) this.failing = this.outage.calls;
    if (!this.failing) return;
    this.failing--;
    throw new BackstageError("CALL", `/agents/${AGENT_ID}`, 502, "Bad Gateway");
  }

  /** @param {string} questionId @param {string} answer */
  accept(questionId, answer) {
    if (this.status() !== "needs_input") throw new BackstageError("POST", `/agents/${AGENT_ID}/reply`, 409, "not needs_input");
    this.accepted.push(`${questionId}=${answer}`);
    this.replied = true;
    this.available = this.log.length;
    this.wake();
  }

  /** Waits until the agent produces more envelopes or stops. @param {AbortSignal} signal */
  more(signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      this.waiters.add(() => resolve(undefined));
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
    });
  }

  client() {
    const world = this;
    return {
      /** @param {any} request */
      createAgent(request) {
        world.record("createAgent", [request]);
        return world.gate("createAgent", () => ((world.created = AGENT_ID), { id: AGENT_ID, status: "queued" }));
      },
      /** @param {string} id */
      getAgent(id) {
        world.record("getAgent", [id]);
        return world.gate("getAgent", () => {
          world.reach(world.outage?.start === "question" && world.status() === "needs_input");
          return world.agent();
        });
      },
      /** @param {string} id @param {string} questionId @param {string} answer */
      reply(id, questionId, answer) {
        world.record("reply", [id, questionId, answer]);
        return world.gate("reply", () => {
          const start = world.outage?.start;
          const first = world.failing === null;
          if (start === "landed" && first) world.accept(questionId, answer);
          world.reach(start !== "question");
          if (start === "late" && !world.replied) world.accept(questionId, answer);
          world.accept(questionId, answer);
          return null;
        });
      },
      /** @param {string} id @param {string} text */
      message(id, text) {
        world.record("message", [id, text]);
        return world.gate("message", () => null);
      },
      /** @param {string} id */
      stop(id) {
        world.record("stop", [id]);
        return world.gate("stop", () => {
          world.stopped = true;
          world.wake();
          return null;
        });
      },
      /**
       * Envelopes after `after` (from `after` itself on a reconnect when the server resumes
       * with overlap), ending when the agent is terminal, as Backstage's SSE stream does.
       * The stream breaks once, after `breakAfter` envelopes.
       * @param {string} id @param {number} after @param {AbortSignal} signal @returns {AsyncGenerator<Envelope>}
       */
      async *events(id, after, signal) {
        world.record("events", [id, after]);
        const connection = ++world.connections;
        if (signal.aborted) throw abortError();
        world.reach();
        let cursor = connection > 1 && world.resume === "overlap" && after >= 0 ? after - 1 : after;
        for (;;) {
          if (signal.aborted) throw abortError();
          if (!world.broken && world.delivered === world.breakAfter) {
            world.broken = true;
            if (world.breakMode === "eof") return;
            if (world.breakMode === "finish") return void (world.visible = world.log[world.available - 1].seq);
            throw Object.assign(new Error(`Backstage GET /agents/${id}/events returned 503: upstream reset`), { status: 503 });
          }
          const next = world.log.slice(0, world.available).find((e) => e.seq > cursor);
          if (!next) {
            if (TERMINAL.has(world.status())) return;
            await world.more(signal);
            continue;
          }
          const envelope = await world.gate(
            `events#${connection} seq ${next.seq} ${next.event.type}${next.event.status ? ` ${next.event.status}` : ""}`,
            () => {
              world.visible = Math.max(world.visible, next.seq);
              world.delivered++;
              return next;
            },
            signal,
          );
          cursor = envelope.seq;
          yield envelope;
        }
      },
    };
  }

  /** T3's side of one bridge process: records updates and answers each question. @param {string} tag */
  acp(tag) {
    const world = this;
    const connection = {
      dead: false,
      /** @param {string} method @param {any} params */
      notify(method, params) {
        if (!connection.dead && method === "session/update") world.updates.push({ bridge: tag, update: params.update });
      },
      /** @param {string} method @param {any} params */
      request(method, params) {
        world.record(method, [params]);
        const content = Object.fromEntries(world.scenario.questions.map((q) => [q.questionId, ANSWER]));
        return world.gate(method, () => ({ action: "accept", content }));
      },
    };
    return connection;
  }

  /** @param {string} dir @param {string} tag */
  bridge(dir, tag) {
    this.bridgeTag = tag;
    const acp = this.acp(tag);
    const bridge = createBridge({
      config: { backstageUrl: "", token: "", stateDir: dir, repo: "alaborderie/cloud-agent-runner-sandbox", base: "main", defaultModel: "sol", models: [{ id: "sol", name: "Sol", tier: "sol" }] },
      client: /** @type {any} */ (this.client()),
      acp: () => /** @type {any} */ (acp),
    });
    return { bridge, acp };
  }

  /** @param {string} [tag] */
  updatesOf(tag) {
    return this.updates.filter((u) => tag === undefined || u.bridge === tag).map((u) => u.update);
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Releases pending steps one at a time, oldest first, until the turn settles. `before` runs
 * right before a step is released and can deliver an event there, or drop the bridge.
 * @param {World} world @param {Promise<any>} turn
 * @param {{ before?: (step: number, label: string) => void | "drop", timers?: { runAll: () => void } }} [hooks]
 * @returns {Promise<Outcome>}
 */
async function drive(world, turn, hooks = {}) {
  /** @type {{ outcome: Outcome | null }} */
  const box = { outcome: null };
  turn.then(
    (value) => (box.outcome = { value }),
    (error) => (box.outcome = { error }),
  );
  let idle = 0;
  for (;;) {
    await tick();
    if (box.outcome) return box.outcome;
    const next = world.pending.shift();
    if (next) {
      idle = 0;
      world.steps.push(next.label);
      if (hooks.before?.(world.steps.length, next.label) === "drop") {
        world.steps.pop();
        return { dropped: true };
      }
      // Lets a Stop delivered by `before` run before the step resolves.
      if (hooks.before) await tick();
      next.release();
      continue;
    }
    hooks.timers?.runAll();
    if (++idle > 25) return { hung: true };
  }
}

/** Releases what is left (a Stop still in flight) so nothing dangles. @param {World} world */
async function drain(world) {
  for (let i = 0; i < 50 && world.pending.length > 0; i++) {
    /** @type {Pending} */ (world.pending.shift()).release();
    await tick();
  }
}

/** @param {World} world @param {string} dir @param {string} text */
async function startTurn(world, dir, text) {
  const { bridge, acp } = world.bridge(dir, "A");
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: dir }));
  const turn = /** @type {Promise<any>} */ (bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text }] }));
  return { bridge, acp, sessionId, turn };
}

/** @param {Scenario} sc @param {WorldOptions} [options] */
async function baseline(sc, options) {
  const world = new World(sc, options);
  const { turn } = await startTurn(world, stateDir(), BRIEF);
  const outcome = await drive(world, turn);
  if (!outcome.value) throw new Error(`baseline ${sc.name} did not end its turn: ${outcome.hung ? `hung after ${world.steps.at(-1)}` : outcome.error}`);
  return { world, result: outcome.value, updates: world.updatesOf(), steps: [...world.steps] };
}

/** @param {Outcome} outcome @param {World} world */
const describeOutcome = (outcome, world) =>
  outcome.hung
    ? `session/prompt never settled (last step: ${world.steps.at(-1)}; pending: ${world.pending.map((p) => p.label).join(", ") || "none"})`
    : outcome.error
      ? `session/prompt failed: ${outcome.error.message}`
      : `stopReason ${outcome.value?.stopReason}`;

/** @param {Update} u */
function keyOf(u) {
  if (typeof u.toolCallId === "string") return `${u.sessionUpdate} ${u.toolCallId}`;
  const text = u.content?.text;
  if (typeof text === "string") return `${u.sessionUpdate} ${JSON.stringify(text.length > 70 ? `${text.slice(0, 67)}...` : text)}`;
  return `${u.sessionUpdate} ${JSON.stringify(u).slice(0, 80)}`;
}

/**
 * Asserts that `actual` shows the same updates as `expected`, in order, with none missing
 * and none twice; on failure the message names them.
 * @param {string} context @param {Update[]} expected @param {Update[]} actual
 */
function assertSameUpdates(context, expected, actual) {
  const counts = new Map();
  for (const u of expected) counts.set(keyOf(u), (counts.get(keyOf(u)) ?? 0) + 1);
  for (const u of actual) counts.set(keyOf(u), (counts.get(keyOf(u)) ?? 0) - 1);
  const missing = [...counts].filter(([, n]) => n > 0).map(([key, n]) => (n > 1 ? `${key} x${n}` : key));
  const duplicated = [...counts].filter(([, n]) => n < 0).map(([key, n]) => (n < -1 ? `${key} x${-n}` : key));
  const ids = actual.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.toolCallId);
  const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  const at = expected.findIndex((u, i) => i >= actual.length || keyOf(u) !== keyOf(actual[i]));
  const first = at < 0 ? (actual.length > expected.length ? expected.length : -1) : at;
  const lines = [];
  if (missing.length) lines.push(`missing: ${missing.join("; ")}`);
  if (duplicated.length) lines.push(`duplicated: ${duplicated.join("; ")}`);
  if (twice.length) lines.push(`tool items shown twice: ${twice.join(", ")}`);
  if (first >= 0) lines.push(`first difference at update #${first}: expected ${expected[first] ? keyOf(expected[first]) : "nothing"}, got ${actual[first] ? keyOf(actual[first]) : "nothing"}`);
  if (lines.length) assert.fail(`${context}: updates differ from the uninterrupted turn\n  ${lines.join("\n  ")}`);
  assert.deepEqual(actual.at(-1), expected.at(-1), `${context}: the final message differs`);
  assert.deepEqual(actual, expected, `${context}: an update's content differs`);
}

/** @type {Record<string, Scenario>} */
const scenarios = Object.fromEntries(STREAMS.map((name) => [name, scenario(name)]));
/** @type {Record<string, Awaited<ReturnType<typeof baseline>>>} */
const baselines = Object.fromEntries(await Promise.all(STREAMS.map(async (name) => [name, await baseline(scenarios[name])])));
/** @param {Scenario} sc */
const envelopeCount = (sc) => sc.firstRun.length + sc.afterReply.length;

const counts = { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0 };

test("baselines: each turn ends with every tool item once and the final message", () => {
  for (const name of STREAMS) {
    const { result, updates, world } = baselines[name];
    const expected = name === "opencode-cancelled" ? "cancelled" : "end_turn";
    assert.equal(result.stopReason, expected, `${name} ends ${expected}`);
    const ids = updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.toolCallId);
    const calls = [...scenarios[name].firstRun, ...scenarios[name].afterReply].filter((e) => e.event.type === "tool.call");
    assert.equal(ids.length, calls.length, `${name}: one tool item per call`);
    assert.equal(new Set(ids).size, ids.length, `${name}: no tool item twice`);
    assert.match(updates.at(-1)?.content?.text ?? "", /^Cloud agent ag_1 (succeeded|stopped)\./, `${name}: final message`);
    assert.equal(world.delivered, envelopeCount(scenarios[name]), `${name}: every envelope is delivered once`);
  }
});

// P1: Stop at any point of a turn that creates an agent, follows a stream with a blocking
// question, posts the answer, and finishes.
const p1 = baselines["opencode-needs-input"];
test("P1 baseline: the turn creates the agent, asks the question, replies, and finishes", () => {
  for (const label of ["createAgent", "elicitation/create", "reply"]) assert.ok(p1.steps.includes(label), `the turn has a ${label} step`);
  assert.equal(p1.result.stopReason, "end_turn");
});
for (let k = 1; k <= p1.steps.length; k++) {
  const label = p1.steps[k - 1];
  counts.P1++;
  const name = `P1 Stop before step ${k} (${label} resolves)`;
  test(name, async () => {
    const world = new World(scenarios["opencode-needs-input"]);
    const { bridge, sessionId, turn } = await startTurn(world, stateDir(), BRIEF);
    const outcome = await drive(world, turn, {
      before(step) {
        if (step !== k) return;
        world.cancelled = true;
        bridge.onNotification("session/cancel", { sessionId });
      },
    });
    await drain(world);
    assert.equal(world.steps[k - 1], label, `${name}: the run left the baseline path before step ${k}`);
    assert.ok(outcome.value?.stopReason === "cancelled", `${name}: ${describeOutcome(outcome, world)}, expected stopReason cancelled`);
    if (world.created !== null) {
      const stops = world.calls.filter((c) => c.method === "stop" && c.afterCancel && c.args[0] === world.created);
      assert.ok(stops.length > 0, `${name}: agent ${world.created} was created but never stopped`);
    }
    const late = world.calls.filter((c) => (c.method === "reply" || c.method === "message") && c.afterCancel);
    assert.deepEqual(late.map((c) => `${c.method} ${JSON.stringify(c.args.slice(1))}`), [], `${name}: posted to the agent after Stop`);
    const asked = world.calls.filter((c) => c.method === "elicitation/create" && c.afterCancel);
    assert.equal(asked.length, 0, `${name}: asked T3 a question after Stop`);
  });
}

// P2: the event stream breaks after any number of envelopes, and the bridge reconnects.
for (const name of STREAMS) {
  const sc = scenarios[name];
  const expected = baselines[name];
  for (const mode of /** @type {BreakMode[]} */ (["eof", "503"])) {
    for (const resume of /** @type {Resume[]} */ (["exact", "overlap"])) {
      for (let n = 0; n < envelopeCount(sc); n++) {
        counts.P2++;
        const title = `P2 stream ${mode === "eof" ? "ends" : "fails with 503"} after ${n} envelopes (${name}, server resumes ${resume === "exact" ? "after the cursor" : "from the cursor"})`;
        test(title, async (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          const world = new World(sc, { breakAfter: n, breakMode: mode, resume });
          const { turn } = await startTurn(world, stateDir(), BRIEF);
          const outcome = await drive(world, turn, { timers: t.mock.timers });
          assert.ok(outcome.value, `${title}: ${describeOutcome(outcome, world)}`);
          assert.ok(world.broken, `${title}: the stream never broke`);
          assert.equal(outcome.value.stopReason, expected.result.stopReason, `${title}: stopReason`);
          assertSameUpdates(title, expected.updates, world.updatesOf());
        });
      }
    }
  }
}

// P3: T3 restarts after any number of envelopes; a fresh bridge loads the session and resumes.
for (const name of STREAMS) {
  const sc = scenarios[name];
  const expected = baselines[name];
  for (const resume of /** @type {Resume[]} */ (["exact", "overlap"])) {
    for (let n = 0; n < envelopeCount(sc); n++) {
      counts.P3++;
      const title = `P3 T3 restarts after ${n} envelopes (${name}, server resumes ${resume === "exact" ? "after the cursor" : "from the cursor"})`;
      test(title, async () => {
        const world = new World(sc, { resume });
        const dir = stateDir();
        const first = await startTurn(world, dir, BRIEF);
        const cut = await drive(world, first.turn, { before: () => (world.created !== null && world.delivered === n ? "drop" : undefined) });
        assert.ok(cut.dropped, `${title}: the first bridge ended its turn before the restart point (${describeOutcome(cut, world)})`);
        // The first process is gone: its pending calls never answer and T3 hears nothing more from it.
        first.acp.dead = true;
        world.pending = [];
        const second = world.bridge(dir, "B");
        await second.bridge.onRequest("session/load", { sessionId: first.sessionId, cwd: dir });
        const turn = /** @type {Promise<any>} */ (second.bridge.onRequest("session/prompt", { sessionId: first.sessionId, prompt: [{ type: "text", text: RESUME }] }));
        const outcome = await drive(world, turn);
        assert.ok(outcome.value, `${title}: the resumed turn ${describeOutcome(outcome, world)}`);
        assert.equal(outcome.value.stopReason, expected.result.stopReason, `${title}: stopReason`);
        const sent = world.calls.filter((c) => c.bridge === "B" && (c.method === "createAgent" || c.method === "message" || (c.method === "reply" && c.args[2] !== ANSWER)));
        assert.deepEqual(sent.map((c) => `${c.method} ${JSON.stringify(c.args.at(-1))}`), [], `${title}: the resume prompt was sent to Backstage`);
        assertSameUpdates(title, expected.updates, [...world.updatesOf("A"), ...world.updatesOf("B")]);
      });
    }
  }
}

// P4: the stream ends cleanly after any number of envelopes while the agent produces the rest of
// its run, so the bridge reads a status that is already terminal (or needs_input).
for (const name of STREAMS) {
  const sc = scenarios[name];
  const expected = baselines[name];
  for (let n = 0; n < envelopeCount(sc); n++) {
    counts.P4++;
    const title = `P4 stream ends after ${n} envelopes while the agent finishes (${name})`;
    test(title, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const world = new World(sc, { breakAfter: n, breakMode: "finish" });
      const { turn } = await startTurn(world, stateDir(), BRIEF);
      const outcome = await drive(world, turn, { timers: t.mock.timers });
      assert.ok(outcome.value, `${title}: ${describeOutcome(outcome, world)}`);
      assert.equal(outcome.value.stopReason, expected.result.stopReason, `${title}: stopReason`);
      assertSameUpdates(title, expected.updates, world.updatesOf());
    });
  }
}

// P5: Backstage goes down around a question, as during a deploy, and comes back.
for (const start of /** @type {OutageStart[]} */ (["question", "lost", "landed", "late"])) {
  for (const calls of [1, 10]) {
    counts.P5++;
    const title = `P5 Backstage fails ${calls} call(s) in a row (${start})`;
    test(title, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const world = new World(scenarios["opencode-needs-input"], { outage: { start, calls } });
      const { turn } = await startTurn(world, stateDir(), BRIEF);
      const outcome = await drive(world, turn, { timers: t.mock.timers });
      assert.ok(outcome.value, `${title}: ${describeOutcome(outcome, world)}`);
      assert.equal(world.failing, 0, `${title}: the outage ran`);
      assert.equal(outcome.value.stopReason, "end_turn", `${title}: stopReason`);
      assert.equal(world.calls.filter((c) => c.method === "elicitation/create").length, 1, `${title}: T3 shows the question once`);
      assert.deepEqual(world.accepted, [`${world.scenario.questions[0].questionId}=${ANSWER}`], `${title}: Backstage gets the answer once`);
      assertSameUpdates(title, p1.updates, world.updatesOf());
    });
  }
}

for (const start of /** @type {OutageStart[]} */ (["question", "lost"])) {
  test(`P5 a Backstage that never comes back fails the turn with its error (${start})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const world = new World(scenarios["opencode-needs-input"], { outage: { start, calls: Infinity } });
    const { turn } = await startTurn(world, stateDir(), BRIEF);
    const outcome = await drive(world, turn, { timers: t.mock.timers });
    assert.equal(outcome.error?.status, 502, describeOutcome(outcome, world));
  });
}

test("P5 Stop during the outage ends the turn and posts no answer once Backstage is back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let retry = 1; retry <= 4; retry++) {
    const world = new World(scenarios["opencode-needs-input"], { outage: { start: "lost", calls: 3 } });
    const { bridge, sessionId, turn } = await startTurn(world, stateDir(), BRIEF);
    let calls = 0;
    const outcome = await drive(world, turn, {
      timers: t.mock.timers,
      before() {
        if (world.failing === null || ++calls !== retry) return;
        world.cancelled = true;
        bridge.onNotification("session/cancel", { sessionId });
      },
    });
    await drain(world);
    assert.ok(world.cancelled, `Stop was delivered before retry ${retry}`);
    assert.equal(outcome.value?.stopReason, "cancelled", `Stop before retry ${retry}: ${describeOutcome(outcome, world)}`);
    assert.deepEqual(world.calls.filter((c) => c.method === "reply" && c.afterCancel), [], `Stop before retry ${retry}: posted an answer after Stop`);
  }
});

test("interleavings enumerated", (t) => {
  t.diagnostic(`P1 ${counts.P1} Stop points, P2 ${counts.P2} stream breaks, P3 ${counts.P3} restarts, P4 ${counts.P4} clean ends during a finish, P5 ${counts.P5} outages`);
  assert.ok(counts.P1 > 0 && counts.P2 > 0 && counts.P3 > 0 && counts.P4 > 0 && counts.P5 > 0);
});
