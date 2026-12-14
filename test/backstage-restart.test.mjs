// @ts-check
// Backstage restarts for a few seconds during a deploy. A question and its answer must survive
// 5xx failures on the calls that fetch the question and post the answer.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { backstageClient, BackstageError } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

const TOKEN = "cat_restart";
const AGENT = "ag_restart";
const API = "/api/cloud-agents";

const sse = (/** @type {{ seq: number, runId: string | null, event: any }} */ row) =>
  `id: ${row.seq}\nevent: agent-event\ndata: ${JSON.stringify(row)}\n\n`;
const env = (/** @type {number} */ seq, /** @type {any} */ event) => ({ seq, runId: "run-1", event });
const agentView = (/** @type {Record<string, any>} */ over = {}) => ({
  id: AGENT,
  status: "running",
  branch: "cloud-agent/restart",
  openQuestions: [],
  ...over,
});
const openQuestion = { questionId: "ask-1", runId: "run-1", question: "Should I continue?", options: ["yes", "no"] };
const backstageError = (/** @type {string} */ name, /** @type {string} */ message, /** @type {number} */ statusCode) => ({
  error: { name, message },
  response: { statusCode },
});
const SSE_HEADERS = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" };

/** @param {http.ServerResponse} res @param {number} status @param {unknown} [body] */
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

/**
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: any) => any} handler
 */
async function startApi(handler) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    await handler(req, res, url, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve(undefined)))),
  };
}

/** @param {{ backstageUrl?: string, client?: any, onElicit: (params: any) => any }} options */
function bridgeFixture({ backstageUrl = "", client = null, onElicit }) {
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const elicitations = [];
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-restart-"));
  /** @type {any} */
  const config = {
    backstageUrl,
    token: TOKEN,
    stateDir,
    repo: "o/r",
    base: "main",
    defaultModel: "flash",
    models: [{ id: "flash", name: "Flash", tier: "flash" }],
  };
  const acp = {
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method @param {any} params */
    request(method, params) {
      if (method !== "elicitation/create") return Promise.resolve({});
      elicitations.push(params);
      return Promise.resolve(onElicit(params));
    },
  };
  const backend = client ?? backstageClient(config);
  return {
    bridge: createBridge({ config, client: /** @type {any} */ (backend), acp: () => /** @type {any} */ (acp) }),
    updates,
    elicitations,
    stateDir,
  };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");

for (const failure of ["getAgent", "reply"]) {
  test(`a 502 while Backstage restarts during ${failure === "getAgent" ? "the question" : "the answer"} is retried`, async (t) => {
    let getReads = 0;
    let replyAttempts = 0;
    let replied = false;
    let streams = 0;
    /** @type {() => void} */
    let wake = () => {};
    const repliedPromise = new Promise((resolve) => (wake = /** @type {any} */ (resolve)));
    /** @type {any[]} */
    const replies = [];

    const api = await startApi((req, res, url, body) => {
      if (req.method === "POST" && url.pathname === `${API}/agents`) return send(res, 201, agentView({ status: "queued" }));
      if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}`) {
        getReads++;
        if (failure === "getAgent" && getReads === 1) return send(res, 502, backstageError("BadGateway", "restarting", 502));
        return send(res, 200, agentView({ status: replied ? "succeeded" : "needs_input", openQuestions: replied ? [] : [openQuestion] }));
      }
      if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}/events`) {
        if (++streams > 1) return send(res, 401, backstageError("AuthenticationError", "unexpected reconnect", 401));
        res.writeHead(200, SSE_HEADERS);
        res.write(": connected\n\n");
        res.write(sse(env(1, { type: "agent.run_started", runId: "run-1", reason: "initial" })));
        res.write(sse(env(2, { type: "agent.status", status: "needs_input" })));
        return repliedPromise.then(() => {
          if (res.writableEnded || res.destroyed) return;
          res.write(sse(env(3, { type: "agent.run_started", runId: "run-1", reason: "reply" })));
          res.write(sse(env(4, { type: "assistant.message", text: `Finished after ${failure} retry.`, parent_call_id: null })));
          res.write(sse(env(5, { type: "agent.status", status: "succeeded" })));
          res.end();
        });
      }
      if (req.method === "POST" && url.pathname === `${API}/agents/${AGENT}/reply`) {
        replyAttempts++;
        replies.push(body);
        if (failure === "reply" && replyAttempts === 1) return send(res, 502, backstageError("BadGateway", "restarting", 502));
        replied = true;
        send(res, 202, agentView({ status: "running" }));
        wake();
        return;
      }
      send(res, 404, backstageError("NotFoundError", "no route", 404));
    });
    t.after(api.close);

    const { bridge, updates, elicitations, stateDir } = bridgeFixture({ backstageUrl: api.url, onElicit: () => ({ action: "accept", content: { "ask-1": "yes" } }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    const result = await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "<user_request>\nAsk first\n</user_request>" }] });

    assert.deepEqual(result, { stopReason: "end_turn" });
    assert.equal(elicitations.length, 1, "the question is shown once");
    assert.equal(replyAttempts, failure === "reply" ? 2 : 1, "the answer is posted after Backstage is back");
    assert.deepEqual(replies.at(-1), { questionId: "ask-1", answer: "yes" });
    assert.match(messageText(updates), /Finished after (getAgent|reply) retry\./);
    assert.match(messageText(updates), /Cloud agent ag_restart succeeded\./);
  });
}

test("retried replies reconcile applied answers, skip a reused question id, and fail after 30 tries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  /** @param {Promise<any>} turn @param {number} [max] */
  async function settle(turn, max = 40) {
    let settled = false;
    void turn.finally(() => (settled = true));
    for (let i = 0; i < max && !settled; i++) {
      await tick();
      t.mock.timers.tick(1_000);
    }
    return turn;
  }

  // The first POST landed but its response was lost; the retry gets 409, and the question is gone.
  {
    /** @type {string[]} */
    const replies = [];
    let attempts = 0;
    let conflict = false;
    const client = {
      createAgent: async () => agentView({ status: "queued" }),
      getAgent: async () => {
        const open = !conflict;
        return agentView({ status: open ? "needs_input" : "succeeded", openQuestions: open ? [openQuestion] : [] });
      },
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        replies.push(`${id}:${questionId}:${answer}`);
        attempts++;
        if (attempts === 1) throw new BackstageError("POST", `/agents/${id}/reply`, 502, "restarting");
        conflict = true;
        throw new BackstageError("POST", `/agents/${id}/reply`, 409, '{"error":"no_such_open_question"}');
      },
      events: async function* () {
        yield env(1, { type: "agent.run_started", runId: "run-1", reason: "initial" });
        yield env(2, { type: "agent.status", status: "needs_input" });
        yield env(3, { type: "agent.run_started", runId: "run-1", reason: "reply" });
        yield env(4, { type: "assistant.message", text: "The first reply had already landed.", parent_call_id: null });
        yield env(5, { type: "agent.status", status: "succeeded" });
      },
    };
    const { bridge, updates, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "accept", content: { "ask-1": "yes" } }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
    assert.deepEqual(await settle(turn), { stopReason: "end_turn" });
    assert.deepEqual(replies, [`${AGENT}:ask-1:yes`, `${AGENT}:ask-1:yes`]);
    assert.match(messageText(updates), /The first reply had already landed\./);
  }

  // The first POST landed and the new run already asks a new question with the same id.
  {
    /** @type {string[]} */
    const replies = [];
    let reads = 0;
    const newQuestion = { ...openQuestion, runId: "run-2", question: "A new question?" };
    const client = {
      createAgent: async () => agentView({ status: "queued" }),
      getAgent: async () => {
        reads++;
        if (reads === 1) return agentView({ status: "needs_input", openQuestions: [openQuestion] });
        if (reads === 2) return agentView({ status: "needs_input", openQuestions: [newQuestion] });
        return agentView({ status: "succeeded" });
      },
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        replies.push(`${id}:${questionId}:${answer}`);
        throw new BackstageError("POST", `/agents/${id}/reply`, 502, "restarting");
      },
      events: async function* () {
        yield env(1, { type: "agent.run_started", runId: "run-1", reason: "initial" });
        yield env(2, { type: "agent.status", status: "needs_input" });
        yield env(3, { type: "agent.run_started", runId: "run-2", reason: "reply" });
        yield env(4, { type: "assistant.message", text: "The new run continued.", parent_call_id: null });
        yield env(5, { type: "agent.status", status: "succeeded" });
      },
    };
    const { bridge, updates, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "accept", content: { "ask-1": "yes" } }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
    assert.deepEqual(await settle(turn), { stopReason: "end_turn" });
    assert.deepEqual(replies, [`${AGENT}:ask-1:yes`], "the old answer is not replayed to the new question");
    assert.match(messageText(updates), /The new run continued\./);
  }

  // Backstage stays down past the retry limit; the turn fails visibly instead of hanging.
  {
    let replies = 0;
    const client = {
      createAgent: async () => agentView({ status: "queued" }),
      getAgent: async () => agentView({ status: "needs_input", openQuestions: [openQuestion] }),
      reply: async (/** @type {string} */ id) => {
        replies++;
        throw new BackstageError("POST", `/agents/${id}/reply`, 502, "restarting");
      },
      events: async function* () {
        yield env(1, { type: "agent.run_started", runId: "run-1", reason: "initial" });
        yield env(2, { type: "agent.status", status: "needs_input" });
      },
    };
    const { bridge, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "accept", content: { "ask-1": "yes" } }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }).then(
      () => assert.fail("the turn should fail when Backstage never returns"),
      (/** @type {Error} */ error) => error,
    );
    const error = await settle(turn);
    assert.match(error.message, /POST \/agents\/ag_restart\/reply returned 502/);
    assert.equal(replies, 31, "the answer was tried once and retried 30 times");
  }

  // Closing the session while the retry's GET is in flight does not post the answer.
  {
    let replies = 0;
    let reads = 0;
    /** @type {() => void} */
    let readStarted = () => {};
    /** @type {(value: any) => void} */
    let releaseRead = () => {};
    const started = new Promise((resolve) => (readStarted = /** @type {any} */ (resolve)));
    const pendingRead = new Promise((resolve) => (releaseRead = /** @type {any} */ (resolve)));
    const client = {
      createAgent: async () => agentView({ status: "queued" }),
      getAgent: async () => {
        reads++;
        if (reads === 1) return agentView({ status: "needs_input", openQuestions: [openQuestion] });
        readStarted();
        return pendingRead;
      },
      reply: async (/** @type {string} */ id) => {
        replies++;
        throw new BackstageError("POST", `/agents/${id}/reply`, 502, "restarting");
      },
      events: async function* () {
        yield env(1, { type: "agent.run_started", runId: "run-1", reason: "initial" });
        yield env(2, { type: "agent.status", status: "needs_input" });
      },
    };
    const { bridge, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "accept", content: { "ask-1": "yes" } }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] }).then(
      (value) => ({ value }),
      (/** @type {Error} */ error) => ({ error }),
    );
    await tick();
    t.mock.timers.tick(1_000);
    await started;
    await bridge.onRequest("session/close", { sessionId });
    releaseRead(agentView({ status: "needs_input", openQuestions: [openQuestion] }));
    const outcome = await turn;
    if ("error" in outcome) assert.fail(outcome.error.message);
    assert.deepEqual(outcome.value, { stopReason: "cancelled" });
    assert.equal(replies, 1, "no answer is posted after session/close");
  }

  // Stop while the status lookup after a 502 is in flight does not post a queued message.
  {
    let secondPhase = false;
    let secondReads = 0;
    let messages = 0;
    /** @type {() => void} */
    let readStarted = () => {};
    /** @type {(value: any) => void} */
    let releaseRead = () => {};
    const started = new Promise((resolve) => (readStarted = /** @type {any} */ (resolve)));
    const pendingRead = new Promise((resolve) => (releaseRead = /** @type {any} */ (resolve)));
    const client = {
      createAgent: async () => agentView({ status: "succeeded" }),
      getAgent: async () => {
        if (secondPhase) {
          secondReads++;
          if (secondReads === 1) throw new BackstageError("GET", `/agents/${AGENT}`, 502, "restarting");
          if (secondReads === 2) {
            readStarted();
            return pendingRead;
          }
        }
        return agentView({ status: "succeeded" });
      },
      message: async () => {
        messages++;
        return agentView({ status: "running" });
      },
      stop: async () => agentView({ status: "stopped" }),
      events: async function* () {
        yield env(1, { type: "agent.status", status: "succeeded" });
      },
    };
    const { bridge, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "cancel" }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "First run" }] });
    secondPhase = true;
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Queued answer" }] }).then(
      (value) => ({ value }),
      (/** @type {Error} */ error) => ({ error }),
    );
    await tick();
    t.mock.timers.tick(1_000);
    await started;
    bridge.onNotification("session/cancel", { sessionId });
    releaseRead(agentView({ status: "stopped" }));
    const outcome = await turn;
    if ("error" in outcome) assert.fail(outcome.error.message);
    assert.deepEqual(outcome.value, { stopReason: "cancelled" });
    assert.equal(messages, 0, "no message is posted after Stop");
  }

  // A top-level prompt used as the answer also survives a 502 on reply.
  {
    let attempts = 0;
    /** @type {any[]} */
    const replies = [];
    let replied = false;
    const client = {
      createAgent: async () => agentView({ status: "needs_input", openQuestions: [openQuestion] }),
      getAgent: async () => agentView({ status: replied ? "succeeded" : "needs_input", openQuestions: replied ? [] : [openQuestion] }),
      reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
        attempts++;
        replies.push({ id, questionId, answer });
        if (attempts === 1) throw new BackstageError("POST", `/agents/${id}/reply`, 502, "restarting");
        replied = true;
        return agentView({ status: "running" });
      },
      events: async function* () {
        yield env(1, { type: "agent.run_started", runId: "run-1", reason: "reply" });
        yield env(2, { type: "assistant.message", text: "Top-level answer survived.", parent_call_id: null });
        yield env(3, { type: "agent.status", status: "succeeded" });
      },
    };
    const { bridge, updates, stateDir } = bridgeFixture({ client, onElicit: () => ({ action: "cancel" }) });
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
    await bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask first" }] });
    const turn = bridge.onRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: "The answer" }] });
    assert.deepEqual(await settle(turn, 5), { stopReason: "end_turn" });
    assert.deepEqual(replies, [
      { id: AGENT, questionId: "ask-1", answer: "The answer" },
      { id: AGENT, questionId: "ask-1", answer: "The answer" },
    ]);
    assert.match(messageText(updates), /Top-level answer survived\./);
  }
});
