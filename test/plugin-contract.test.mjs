// @ts-check
// The bridge against the contract the real plugin serves (docs/API.md in
// backstage-plugin-cloud-agents), not against test/fake-backstage.mjs.
//
// Each test states one claim of docs/API.md or of the plugin code and probes the
// bridge with it. A failing test is a suspected bridge bug, not a test bug.
//
// The SSE tests use a local node:http server whose framing is copied from
// plugins/cloud-agents-backend/src/router.ts `sseMessage` and the events route:
// `: connected`, `: ping`, `id: <seq>`, `event: agent-event`, one-line data, and
// a close after the terminal `agent.status`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { BackstageError, backstageClient } from "../src/backstage.mjs";
import { createBridge } from "../src/bridge.mjs";

const TOKEN = "cat_audit";
const AGENT = "ag_audit";
const API = "/api/cloud-agents";

/** One SSE message exactly as router.ts `sseMessage` writes it. */
const sse = (/** @type {{ seq: number, runId: string | null, event: any }} */ row) =>
  `id: ${row.seq}\nevent: agent-event\ndata: {"seq":${row.seq},"runId":${JSON.stringify(row.runId)},"event":${JSON.stringify(row.event)}}\n\n`;

/** @param {number} seq @param {string | null} runId @param {any} event */
const env = (seq, runId, event) => ({ seq, runId, event });

/** The Backstage error body of docs/API.md "Implementation notes". */
const backstageError = (/** @type {string} */ name, /** @type {string} */ message, /** @type {number} */ statusCode) => ({
  error: { name, message },
  response: { statusCode },
});

/** An agent object as `store.toAgent` returns it, with the hub fields the fake omits. */
const agentView = (/** @type {Record<string, any>} */ over = {}) => ({
  id: AGENT,
  kind: "task",
  title: "Audit",
  repo: "o/r",
  base: "main",
  branch: "cloud-agent/audit",
  harness: "opencode",
  model: "opencode-go/deepseek-v4.1-flash",
  effort: "high",
  status: "running",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  runs: [{ id: "run-1", status: "running", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: null, exitCode: null }],
  openQuestions: [],
  prUrl: null,
  parent: { source: "t3", label: "cas-test" },
  parentId: null,
  children: [],
  activity: null,
  ...over,
});

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
};

/** @param {http.ServerResponse} res @param {number} status @param {unknown} body */
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

/**
 * A local HTTP server for one test. `handler` answers each request.
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: any) => any} handler
 */
async function startApi(handler) {
  /** @type {{ method: string, path: string, search: string, body: any }[]} */
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    requests.push({ method: req.method ?? "GET", path: url.pathname, search: url.search, body });
    await handler(req, res, url, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    /** Requests whose path ends with `suffix`. @param {string} suffix */
    hits: (suffix) => requests.filter((r) => r.path.endsWith(suffix)),
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve(undefined)))),
  };
}

/** @param {string} text */
const prompt = (text) => [{ type: "text", text: `<user_request>\n${text}\n</user_request>` }];

/**
 * A bridge with a scripted ACP client, for tests that need no HTTP.
 * @param {{ client: any, onElicit?: (params: any) => any }} options
 */
function scriptedBridge(options) {
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const elicitations = [];
  const acp = {
    updates,
    elicitations,
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method @param {any} params */
    request(method, params) {
      if (method !== "elicitation/create") throw new Error(`unexpected ACP request ${method}`);
      elicitations.push(params);
      return Promise.resolve(options.onElicit?.(params));
    },
  };
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-audit-"));
  /** @type {any} */
  const config = {
    backstageUrl: "http://127.0.0.1:1",
    token: TOKEN,
    stateDir,
    repo: "o/r",
    base: "main",
    defaultModel: "flash",
    models: [{ id: "flash", name: "Cloud flash", tier: "flash" }],
  };
  const bridge = createBridge({ config, client: options.client, acp: () => /** @type {any} */ (acp) });
  return { bridge, acp, updates, elicitations, stateDir };
}

/** A bridge over HTTP, using the real Backstage client. @param {string} url */
function httpBridge(url) {
  /** @type {any[]} */
  const updates = [];
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-audit-"));
  /** @type {any} */
  const config = {
    backstageUrl: url,
    token: TOKEN,
    stateDir,
    repo: "o/r",
    base: "main",
    defaultModel: "flash",
    models: [{ id: "flash", name: "Cloud flash", tier: "flash" }],
  };
  const acp = {
    /** @param {string} method @param {any} params */
    notify(method, params) {
      if (method === "session/update") updates.push(params.update);
    },
    /** @param {string} method @param {any} params */
    request(method, params) {
      if (method === "elicitation/create") return Promise.resolve({ action: "cancel" });
      throw new Error(`unexpected ACP request ${method}`);
    },
  };
  const bridge = createBridge({ config, client: backstageClient(config), acp: () => /** @type {any} */ (acp) });
  return { bridge, updates, stateDir };
}

/** @param {any[]} updates */
const messageText = (updates) =>
  updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");

/** @param {string} stateDir */
const removeState = (stateDir) => fs.rmSync(stateDir, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// 2. SSE framing and reconnect, against a local server that copies the plugin.

test("the SSE parser reads the plugin's framing: comments, id, event, CRLF, multi-line data, and an id without data", async (t) => {
  const api = await startApi((req, res, url) => {
    if (url.pathname !== `${API}/agents/${AGENT}/events`) return send(res, 404, backstageError("NotFoundError", "no route", 404));
    res.writeHead(200, SSE_HEADERS);
    res.write(": connected\n\n");
    res.write(sse(env(1, "run-1", { type: "assistant.message", text: "one", parent_call_id: null })));
    res.write(": ping\n\n");
    // An id without a data line: SSE says ignore it.
    res.write("id: 2\n\n");
    // One JSON payload split over two data lines, written in two chunks.
    res.write('id: 3\nevent: agent-event\ndata: {"seq":3,\n');
    res.write('data: "runId":"run-1","event":{"type":"assistant.message","text":"three","parent_call_id":null}}\n\n');
    // CRLF framing.
    res.write(
      `id: 4\r\nevent: agent-event\r\ndata: ${JSON.stringify(env(4, "run-1", { type: "assistant.message", text: "four", parent_call_id: null }))}\r\n\r\n`,
    );
    res.end();
  });
  t.after(api.close);

  const client = backstageClient({ backstageUrl: api.url, token: TOKEN });
  const controller = new AbortController();
  t.after(() => controller.abort());
  /** @type {any[]} */
  const rows = [];
  for await (const row of client.events(AGENT, -1, controller.signal)) rows.push(row);

  assert.deepEqual(rows.map((r) => r.seq), [1, 3, 4], "the id-only block and comments yield nothing");
  assert.deepEqual(rows.map((r) => r.event.text), ["one", "three", "four"]);
  assert.equal(api.hits(`/events`).length, 1, "a clean close is not retried by the client itself");
});

test("a stream that closes without a terminal status reconnects after the last seq it showed, with no duplicate and no gap", async (t) => {
  let showTerminal = false;
  let streams = 0;
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname === `${API}/agents`) return send(res, 201, agentView({ status: "queued" }));
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}`) {
      return send(res, 200, agentView({ status: showTerminal ? "succeeded" : "running" }));
    }
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}/events`) {
      streams += 1;
      res.writeHead(200, SSE_HEADERS);
      res.write(": connected\n\n");
      if (streams === 1) {
        // A proxy times the stream out mid-run: no terminal agent.status.
        res.write(sse(env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial" })));
        res.write(sse(env(2, "run-1", { type: "assistant.message", text: "Before the cut", parent_call_id: null })));
        return res.end();
      }
      res.write(sse(env(3, "run-1", { type: "assistant.message", text: "After the cut", parent_call_id: null })));
      showTerminal = true;
      res.write(sse(env(4, "run-1", { type: "agent.status", status: "succeeded" })));
      return res.end();
    }
    send(res, 404, backstageError("NotFoundError", `no route ${req.method} ${url.pathname}`, 404));
  });
  t.after(api.close);

  const { bridge, updates, stateDir } = httpBridge(api.url);
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Keep going") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(
    api.hits(`/events`).map((r) => new URLSearchParams(r.search).get("after")),
    [null, "2"],
    "the reconnect asks for the events after the last seq it showed",
  );
  assert.equal(streams, 2, "a terminal status ends the stream and the turn, with no further reconnect");
  const text = messageText(updates);
  assert.equal(text.match(/Before the cut/g)?.length, 1, "no duplicate after reconnect");
  assert.equal(text.match(/After the cut/g)?.length, 1, "no gap after reconnect");
  assert.match(text, /Cloud agent ag_audit succeeded\./);
});

// ---------------------------------------------------------------------------
// 4. A revoked token, a deleted agent, and 5xx or network errors mid-follow.

test("a 401 from a revoked token fails the turn at once with the plugin's message instead of retrying", async (t) => {
  let streams = 0;
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname === `${API}/agents`) return send(res, 201, agentView({ status: "queued" }));
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}`) return send(res, 200, agentView({ status: "running" }));
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}/events`) {
      streams += 1;
      if (streams === 1) {
        res.writeHead(200, SSE_HEADERS);
        res.write(sse(env(1, "run-1", { type: "assistant.message", text: "Before revocation", parent_call_id: null })));
        return res.end();
      }
      return send(res, 401, backstageError("AuthenticationError", "Unknown access token", 401));
    }
    send(res, 404, backstageError("NotFoundError", "no route", 404));
  });
  t.after(api.close);

  const { bridge, stateDir } = httpBridge(api.url);
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const error = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Revoked") }).then(
    () => assert.fail("the turn should fail, not wait forever"),
    (/** @type {Error} */ failure) => failure,
  );
  assert.match(error.message, /returned 401/);
  assert.match(error.message, /Unknown access token/);
  assert.equal(api.hits(`/events`).length, 2, "a 4xx is not retried");
});

test("a 404 for a deleted agent mid-follow fails the turn with the plugin's message", async (t) => {
  let streams = 0;
  let deleted = false;
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname === `${API}/agents`) return send(res, 201, agentView({ status: "queued" }));
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}`) {
      return deleted ? send(res, 404, backstageError("NotFoundError", `No agent ${AGENT}`, 404)) : send(res, 200, agentView({ status: "running" }));
    }
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}/events`) {
      streams += 1;
      if (streams === 1) {
        res.writeHead(200, SSE_HEADERS);
        res.write(sse(env(1, "run-1", { type: "assistant.message", text: "Before deletion", parent_call_id: null })));
        return res.end();
      }
      deleted = true;
      return send(res, 404, backstageError("NotFoundError", `No agent ${AGENT}`, 404));
    }
    send(res, 404, backstageError("NotFoundError", "no route", 404));
  });
  t.after(api.close);

  const { bridge, stateDir } = httpBridge(api.url);
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const error = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Deleted") }).then(
    () => assert.fail("the turn should fail, not wait forever"),
    (/** @type {Error} */ failure) => failure,
  );
  assert.match(error.message, /returned 404/);
  assert.match(error.message, new RegExp(`No agent ${AGENT}`));
  assert.equal(api.hits(`/events`).length, 2);
});

test("a 5xx and a dropped socket mid-follow are retried, and the turn then finishes", async (t) => {
  let streams = 0;
  let showTerminal = false;
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname === `${API}/agents`) return send(res, 201, agentView({ status: "queued" }));
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}`) {
      return send(res, 200, agentView({ status: showTerminal ? "succeeded" : "running" }));
    }
    if (req.method === "GET" && url.pathname === `${API}/agents/${AGENT}/events`) {
      streams += 1;
      if (streams === 1) {
        res.writeHead(200, SSE_HEADERS);
        res.write(sse(env(1, "run-1", { type: "assistant.message", text: "Before errors", parent_call_id: null })));
        return res.end();
      }
      if (streams === 2) return send(res, 500, backstageError("InternalServerError", "boom", 500));
      if (streams === 3) {
        res.writeHead(200, SSE_HEADERS);
        res.write(": connected\n\n");
        return void res.destroy();
      }
      res.writeHead(200, SSE_HEADERS);
      res.write(sse(env(2, "run-1", { type: "assistant.message", text: "Recovered", parent_call_id: null })));
      showTerminal = true;
      res.write(sse(env(3, "run-1", { type: "agent.status", status: "succeeded" })));
      return res.end();
    }
    send(res, 404, backstageError("NotFoundError", "no route", 404));
  });
  t.after(api.close);

  const { bridge, updates, stateDir } = httpBridge(api.url);
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Survive errors") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(streams, 4, "each transient failure reconnects after the 1 s pause");
  const text = messageText(updates);
  assert.equal(text.match(/Recovered/g)?.length, 1);
  assert.match(text, /Cloud agent ag_audit succeeded\./);
});

// ---------------------------------------------------------------------------
// 1. Route shapes the fake does not reproduce: 422 and the 202 agent bodies.

test("a 422 missing_credential from POST /agents reaches the turn with the harness and the credential", async (t) => {
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname === `${API}/agents`) {
      return send(res, 422, { error: "missing_credential", harness: "claude", credential: "claude" });
    }
    send(res, 404, backstageError("NotFoundError", "no route", 404));
  });
  t.after(api.close);

  const { bridge, stateDir } = httpBridge(api.url);
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const error = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Needs a credential") }).then(
    () => assert.fail("the turn should fail"),
    (/** @type {Error} */ failure) => failure,
  );
  assert.match(error.message, /returned 422/);
  assert.match(error.message, /"error":"missing_credential"/);
  assert.match(error.message, /"credential":"claude"/);
});

test("a 202 reply, message, or stop that carries the agent object is accepted like the fake's empty 202", async (t) => {
  const api = await startApi((req, res, url) => {
    if (req.method === "POST" && url.pathname.endsWith("/reply")) return send(res, 202, agentView({ status: "running" }));
    if (req.method === "POST" && url.pathname.endsWith("/messages")) return send(res, 202, agentView({ status: "queued" }));
    if (req.method === "POST" && url.pathname.endsWith("/stop")) return send(res, 202, agentView({ status: "stopped" }));
    send(res, 404, backstageError("NotFoundError", "no route", 404));
  });
  t.after(api.close);

  const client = backstageClient({ backstageUrl: api.url, token: TOKEN });
  assert.equal((await client.reply(AGENT, "ask-1", "yes")).status, "running");
  assert.equal((await client.message(AGENT, "more")).status, "queued");
  assert.equal((await client.stop(AGENT)).status, "stopped");
});

// ---------------------------------------------------------------------------
// 3. Plugin-only events and fields.

test("a failed agent whose error comes in agent.status shows that error, since the plugin sends no run.finished", async (t) => {
  // docs/API.md "Implementation notes": an agent.status of failed that the
  // plugin decided (the Job could not start, or the pod vanished) carries error.
  const client = {
    createAgent: async () => agentView({ status: "running", openQuestions: [] }),
    getAgent: async () => agentView({ status: "failed", activity: { type: "assistant.message", text: "x", ts: "2026-01-01T00:00:00.000Z" } }),
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial", ts: "2026-01-01T00:00:00.000Z" });
      yield env(2, "run-1", {
        type: "agent.status",
        status: "failed",
        error: "Could not create the Job: jobs.batch is forbidden",
        ts: "2026-01-01T00:00:00.000Z",
      });
    },
  };
  const { bridge, updates, stateDir } = scriptedBridge({ client });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const error = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Fail for a reason") }).then(
    () => assert.fail("a failed agent must fail the turn"),
    (/** @type {Error} */ failure) => failure,
  );

  const final = messageText(updates);
  assert.match(final, /Cloud agent ag_audit failed\./);
  assert.match(final, /Error: Could not create the Job: jobs\.batch is forbidden/, "the final message must give the plugin's error");
  assert.doesNotMatch(error.message, /see the thread/, "the turn error must not point at a thread that has no error");
});

test("agent.wake, agent.message, a waiting status, unknown event types, and the activity field do not crash or end the turn", async (t) => {
  const client = {
    createAgent: async () => agentView({ status: "queued", openQuestions: [] }),
    getAgent: async () => agentView({ status: "succeeded" }),
    events: async function* () {
      yield env(1, "run-2", { type: "agent.wake", childId: "ag_child", childStatus: "succeeded", ts: "2026-01-01T00:00:00.000Z" });
      yield env(2, "run-2", { type: "agent.message", text: "Please also update the docs", ts: "2026-01-01T00:00:00.000Z" });
      yield env(3, "run-2", { type: "agent.status", status: "waiting", ts: "2026-01-01T00:00:00.000Z" });
      yield env(4, "run-2", { type: "agent.child_updated", childId: "ag_child", future: { nested: true } });
      yield env(5, "run-2", {
        type: "run.started",
        v: 1,
        seq: 5,
        run_id: "run-2",
        harness: "codex",
        model: "gpt-6.1-sol",
        effort: "high",
        repo: "o/r",
        base: "main",
        branch: "cloud-agent/audit",
        runner_version: "1.0.0",
        harness_version: null,
      });
      yield env(6, "run-2", { type: "assistant.message", text: "After the wake", parent_call_id: null });
      yield env(7, "run-2", { type: "agent.status", status: "succeeded" });
    },
  };
  const { bridge, updates, stateDir } = scriptedBridge({ client });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Wake up") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  const text = messageText(updates);
  assert.match(text, /After the wake/);
  assert.match(text, /Cloud agent ag_audit succeeded\./);
  assert.ok(!text.includes("agent.child_updated"), "an unknown event type yields nothing");
});

test("needs_input with two open questions asks both and posts both answers before the next run is followed", async (t) => {
  /** @type {{ questionId: string, runId: string, question: string, options: string[] }[]} */
  const questions = [
    { questionId: "ask-1", runId: "run-1", question: "Which branch prefix?", options: ["feat", "fix"] },
    { questionId: "ask-2", runId: "run-1", question: "Which file name?", options: [] },
  ];
  /** @type {{ questionId: string, answer: string }[]} */
  const replies = [];
  let openedAfterReplies = -1;
  const client = {
    createAgent: async () => agentView({ status: "needs_input", openQuestions: questions }),
    getAgent: async () => {
      const open = questions.filter((q) => !replies.some((r) => r.questionId === q.questionId));
      return agentView({ status: open.length === 0 ? "succeeded" : "needs_input", openQuestions: open });
    },
    reply: async (/** @type {string} */ id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replies.push({ questionId, answer });
      return agentView({ status: "running" });
    },
    events: async function* () {
      openedAfterReplies = replies.length;
      yield env(1, "run-2", { type: "agent.run_started", runId: "run-2", reason: "reply", ts: "2026-01-01T00:00:00.000Z" });
      yield env(2, "run-2", { type: "assistant.message", text: "Both answers applied.", parent_call_id: null });
      yield env(3, "run-2", { type: "agent.status", status: "succeeded" });
    },
  };
  const { bridge, elicitations, updates, stateDir } = scriptedBridge({
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "feat", "ask-2": "src/fix.ts" } }),
  });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Ask twice") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1);
  assert.deepEqual(Object.keys(elicitations[0].requestedSchema.properties), ["ask-1", "ask-2"]);
  assert.deepEqual(elicitations[0].requestedSchema.required, ["ask-1", "ask-2"]);
  assert.deepEqual(
    replies,
    [
      { questionId: "ask-1", answer: "feat" },
      { questionId: "ask-2", answer: "src/fix.ts" },
    ],
    "each open question gets its own answer",
  );
  assert.equal(openedAfterReplies, 2, "the next run is followed only after both answers, as the plugin waits for a complete set");
  assert.match(messageText(updates), /Cloud agent ag_audit succeeded\./);
});

// ---------------------------------------------------------------------------
// 3. Errors: the latest failure's error is the one shown.

test("a newer plugin-decided failure's error wins over an earlier run.finished error", async (t) => {
  let status = "running";
  let streams = 0;
  const ts = "2026-01-01T00:00:00.000Z";
  const client = {
    createAgent: async () => agentView({ status: "running", openQuestions: [] }),
    getAgent: async () => agentView({ status }),
    message: async () => {
      status = "running";
      return agentView({ status: "queued" });
    },
    events: async function* () {
      streams += 1;
      if (streams === 1) {
        yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial", ts });
        yield env(2, "run-1", { type: "run.finished", status: "stopped", branch: "cloud-agent/audit", pr_url: null, error: "the first run was stopped" });
        status = "stopped";
        yield env(3, "run-1", { type: "agent.status", status: "stopped", ts });
        return;
      }
      yield env(4, "run-2", { type: "agent.run_started", runId: "run-2", reason: "message", ts });
      yield env(5, "run-2", {
        type: "run.started",
        harness: "opencode",
        model: "flash",
        effort: "high",
        repo: "o/r",
        base: "main",
        branch: "cloud-agent/audit",
      });
      status = "failed";
      yield env(6, "run-2", { type: "agent.status", status: "failed", error: "Could not create the Job: jobs.batch is forbidden", ts });
    },
  };
  const { bridge, updates, stateDir } = scriptedBridge({ client });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));

  const first = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("First run") });
  assert.deepEqual(first, { stopReason: "cancelled" });
  assert.match(messageText(updates), /Error: the first run was stopped/, "the run.finished error is still shown for its own run");

  const seen = updates.length;
  const error = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Second run") }).then(
    () => assert.fail("a failed agent must fail the turn"),
    (/** @type {Error} */ failure) => failure,
  );
  const final = messageText(updates.slice(seen));
  assert.doesNotMatch(final, /the first run was stopped/, "an earlier run's error is not reused");
  assert.match(final, /Error: Could not create the Job: jobs\.batch is forbidden/);
  assert.match(error.message, /Could not create the Job: jobs\.batch is forbidden/);
});


// ---------------------------------------------------------------------------
// 4. A Backstage restart during a question or its answer.

test("a 502 on POST /reply after the form answer is retried once Backstage is back, and the turn finishes", { timeout: 5_000 }, async (t) => {
  const ts = "2026-01-01T00:00:00.000Z";
  let answered = false;
  let replyAttempts = 0;
  let resolveAnswered = (/** @type {void} */ _) => {};
  const answeredPromise = new Promise((resolve) => (resolveAnswered = () => resolve(undefined)));
  const question = { questionId: "ask-1", runId: "run-1", question: "Delete README.md?", options: ["yes", "no"] };
  const client = {
    createAgent: async () => agentView({ status: "running", openQuestions: [] }),
    getAgent: async () =>
      agentView({ status: answered ? "succeeded" : "needs_input", openQuestions: answered ? [] : [question] }),
    reply: async (/** @type {string} */ _id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replyAttempts += 1;
      if (replyAttempts === 1) throw new BackstageError("POST", `/agents/${AGENT}/reply`, 502, "Bad Gateway");
      assert.equal(questionId, "ask-1");
      assert.equal(answer, "no");
      answered = true;
      resolveAnswered();
      return agentView({ status: "running" });
    },
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial", ts });
      yield env(2, "run-1", { type: "agent.status", status: "needs_input", ts });
      if (!answered) await answeredPromise;
      yield env(3, "run-2", { type: "agent.run_started", runId: "run-2", reason: "reply", ts });
      yield env(4, "run-2", { type: "assistant.message", text: "Kept README.md.", parent_call_id: null, ts });
      yield env(5, "run-2", { type: "agent.status", status: "succeeded", ts });
    },
  };
  const { bridge, elicitations, updates, stateDir } = scriptedBridge({
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Ask first") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the answer already given in T3 is not asked again");
  assert.equal(replyAttempts, 2, "the failed reply is retried");
  assert.match(messageText(updates), /Kept README\.md\./);
  assert.match(messageText(updates), /Cloud agent ag_audit succeeded\./);
});

test("a 502 while reading the open question is retried and the question still reaches T3", { timeout: 5_000 }, async (t) => {
  const ts = "2026-01-01T00:00:00.000Z";
  let answered = false;
  let reads = 0;
  let resolveAnswered = (/** @type {void} */ _) => {};
  const answeredPromise = new Promise((resolve) => (resolveAnswered = () => resolve(undefined)));
  const question = { questionId: "ask-1", runId: "run-1", question: "Delete README.md?", options: ["yes", "no"] };
  const client = {
    createAgent: async () => agentView({ status: "running", openQuestions: [] }),
    getAgent: async () => {
      if (!answered && ++reads === 1) throw new BackstageError("GET", `/agents/${AGENT}`, 502, "Bad Gateway");
      return agentView({ status: answered ? "succeeded" : "needs_input", openQuestions: answered ? [] : [question] });
    },
    reply: async () => {
      answered = true;
      resolveAnswered();
      return agentView({ status: "running" });
    },
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial", ts });
      yield env(2, "run-1", { type: "agent.status", status: "needs_input", ts });
      if (!answered) await answeredPromise;
      yield env(3, "run-2", { type: "agent.run_started", runId: "run-2", reason: "reply", ts });
      yield env(4, "run-2", { type: "agent.status", status: "succeeded", ts });
    },
  };
  const { bridge, elicitations, updates, stateDir } = scriptedBridge({
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Ask first") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1, "the question is still shown after the failed read");
  assert.equal(elicitations[0].requestedSchema.properties["ask-1"].description, "Delete README.md?");
  assert.match(messageText(updates), /Cloud agent ag_audit succeeded\./);
});

test("a 502 answering an open question with a prompt is retried and the turn finishes", { timeout: 5_000 }, async (t) => {
  const ts = "2026-01-01T00:00:00.000Z";
  let answered = false;
  let replyAttempts = 0;
  let resolveAnswered = (/** @type {void} */ _) => {};
  const answeredPromise = new Promise((resolve) => (resolveAnswered = () => resolve(undefined)));
  const question = { questionId: "ask-1", runId: "run-1", question: "Delete README.md?", options: ["yes", "no"] };
  const client = {
    createAgent: async () => agentView({ status: "needs_input", openQuestions: [question] }),
    getAgent: async () =>
      agentView({ status: answered ? "succeeded" : "needs_input", openQuestions: answered ? [] : [question] }),
    reply: async (/** @type {string} */ _id, /** @type {string} */ questionId, /** @type {string} */ answer) => {
      replyAttempts += 1;
      if (replyAttempts === 1) throw new BackstageError("POST", `/agents/${AGENT}/reply`, 502, "Bad Gateway");
      assert.equal(questionId, "ask-1");
      assert.equal(answer, "no");
      answered = true;
      resolveAnswered();
      return agentView({ status: "running" });
    },
    events: async function* () {
      if (!answered) await answeredPromise;
      yield env(1, "run-2", { type: "agent.run_started", runId: "run-2", reason: "reply", ts });
      yield env(2, "run-2", { type: "agent.status", status: "succeeded", ts });
    },
  };
  const { bridge, updates, stateDir } = scriptedBridge({ client, onElicit: () => ({ action: "cancel" }) });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const first = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Ask first") });
  assert.deepEqual(first, { stopReason: "end_turn" });
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("no") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(replyAttempts, 2, "the failed reply is retried");
  assert.match(messageText(updates), /Cloud agent ag_audit succeeded\./);
});


test("a reply accepted before a 502 is not lost when the retry gets 409", { timeout: 5_000 }, async (t) => {
  const ts = "2026-01-01T00:00:00.000Z";
  let accepted = false;
  let finished = false;
  let replyAttempts = 0;
  let resolveRetry = (/** @type {void} */ _) => {};
  const retryAttempted = new Promise((resolve) => (resolveRetry = () => resolve(undefined)));
  const question = { questionId: "ask-1", runId: "run-1", question: "Delete README.md?", options: ["yes", "no"] };
  const client = {
    createAgent: async () => agentView({ status: "running", openQuestions: [] }),
    getAgent: async () =>
      agentView({
        status: finished ? "succeeded" : accepted ? "running" : "needs_input",
        openQuestions: accepted ? [] : [question],
      }),
    reply: async (/** @type {string} */ _id, /** @type {string} */ _questionId, /** @type {string} */ _answer) => {
      replyAttempts += 1;
      if (replyAttempts === 1) {
        accepted = true;
        throw new BackstageError("POST", `/agents/${AGENT}/reply`, 502, "Bad Gateway");
      }
      resolveRetry();
      throw new BackstageError("POST", `/agents/${AGENT}/reply`, 409, '{"error":"no_such_open_question"}');
    },
    events: async function* () {
      yield env(1, "run-1", { type: "agent.run_started", runId: "run-1", reason: "initial", ts });
      yield env(2, "run-1", { type: "agent.status", status: "needs_input", ts });
      if (replyAttempts < 2) await retryAttempted;
      yield env(3, "run-2", { type: "agent.run_started", runId: "run-2", reason: "reply", ts });
      yield env(4, "run-2", { type: "assistant.message", text: "Kept README.md.", parent_call_id: null, ts });
      finished = true;
      yield env(5, "run-2", { type: "agent.status", status: "succeeded", ts });
    },
  };
  const { bridge, elicitations, updates, stateDir } = scriptedBridge({
    client,
    onElicit: () => ({ action: "accept", content: { "ask-1": "no" } }),
  });
  t.after(() => removeState(stateDir));
  const { sessionId } = /** @type {any} */ (await bridge.onRequest("session/new", { cwd: stateDir }));
  const result = await bridge.onRequest("session/prompt", { sessionId, prompt: prompt("Ask first") });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.equal(elicitations.length, 1);
  assert.equal(replyAttempts, 2);
  assert.match(messageText(updates), /Cloud agent ag_audit succeeded\./);
});
