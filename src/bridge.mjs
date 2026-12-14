// @ts-check
// ACP agent that runs each T3 session as one Backstage cloud agent.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { RpcError, acpNotification, acpRequest, isRecord } from "./acp.mjs";
import { BackstageError } from "./backstage.mjs";
import { parseBrief, resolveTarget, userRequest } from "./config.mjs";
import { TERMINAL_STATUSES, errorOf, finalSummary, initialStreamState, prUrlOf, step } from "./mapping.mjs";
import { callT3Tool, t3McpEndpoint } from "./t3-mcp.mjs";

/**
 * @typedef {import("./config.mjs").Config} Config
 * @typedef {import("./backstage.mjs").BackstageClient} BackstageClient
 * @typedef {import("./backstage.mjs").Agent} Agent
 * @typedef {import("./acp.mjs").Connection} Connection
 * @typedef {import("./acp.mjs").ContentBlock} ContentBlock
 * @typedef {import("./mapping.mjs").StreamState} StreamState
 * @typedef {import("./mapping.mjs").SessionUpdate} SessionUpdate
 * @typedef {import("./t3-mcp.mjs").T3McpEndpoint} T3McpEndpoint
 * @typedef {{ questionId: string, runId: string, answer: string }} PendingAnswer
 * @typedef {PendingAnswer[]} PendingAnswers
 * @typedef {{ cwd: string, modelId: string, agentId: string | null, stream: StreamState, linkedPrUrl: string | null, pendingAnswers: PendingAnswers | null }} SessionRecord
 * @typedef {SessionRecord & { id: string, turn: AbortController | null, t3: T3McpEndpoint | null }} Session
 * @typedef {{ stopReason: "end_turn" | "cancelled" }} PromptResult
 */

const VERSION = "0.1.0";
// T3 sends this prompt after a restart cut a turn short; it is not a message for the agent.
const RESUME_PROMPT = "Continue where you left off.";
const RECONNECT_MS = 1_000;
const MAX_STREAM_FAILURES = 30;

class Cancelled extends Error {}

/** @param {unknown} error */
const permanent = (error) => error instanceof BackstageError && error.status >= 400 && error.status < 500;

/** @param {number} ms @param {AbortSignal} signal */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve(undefined)), { once: true });
  });

/** @template T @param {Promise<T>} promise @param {AbortSignal} signal @returns {Promise<T>} */
const unlessAborted = (promise, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Cancelled());
    signal.addEventListener("abort", () => reject(new Cancelled()), { once: true });
    promise.then(resolve, reject);
  });

/** @param {string} stateDir */
function sessionStore(stateDir) {
  const dir = path.join(stateDir, "sessions");
  const file = (/** @type {string} */ id) => path.join(dir, `${encodeURIComponent(id)}.json`);
  return {
    /** @param {string} id @returns {SessionRecord | null} */
    load: (id) => (fs.existsSync(file(id)) ? JSON.parse(fs.readFileSync(file(id), "utf8")) : null),
    /** @param {Session} session */
    save(session) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      /** @type {SessionRecord} */
      const record = { cwd: session.cwd, modelId: session.modelId, agentId: session.agentId, stream: session.stream, linkedPrUrl: session.linkedPrUrl, pendingAnswers: session.pendingAnswers };
      const tmp = `${file(session.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file(session.id));
    },
  };
}

/** @param {{ config: Config, client: BackstageClient, acp: () => Connection }} deps */
export function createBridge({ config, client, acp }) {
  const store = sessionStore(config.stateDir);
  /** @type {Map<string, Session>} */
  const sessions = new Map();

  const models = (/** @type {string} */ current) => ({
    currentModelId: current,
    availableModels: config.models.map((m) => ({ modelId: m.id, name: m.name })),
  });

  /** @param {string} id */
  const sessionOf = (id) => {
    const session = sessions.get(id);
    if (!session) throw new RpcError(-32602, `Unknown session ${id}`);
    return session;
  };

  /** @param {Session} session @param {SessionUpdate} update */
  const show = (session, update) => acp().notify("session/update", { sessionId: session.id, update });

  /** @param {Session} session @param {string} text */
  const note = (session, text) => show(session, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

  /** @param {string} modelId */
  function modelFields(modelId) {
    const choice = config.models.find((m) => m.id === modelId);
    if (!choice) throw new RpcError(-32602, `Unknown model ${modelId}`);
    if (choice.tier) return { tier: choice.tier };
    return { harness: choice.harness, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) };
  }

  /**
   * Retries a Backstage call while Backstage is unreachable or restarting.
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} call
   * @param {AbortSignal} signal
   * @returns {Promise<T>}
   */
  async function retry(call, signal) {
    let failures = 0;
    for (;;) {
      if (signal.aborted) throw new Cancelled();
      try {
        return await call(signal);
      } catch (error) {
        if (error instanceof Cancelled) throw error;
        if (signal.aborted) throw new Cancelled();
        if (permanent(error)) throw error;
        if (++failures > MAX_STREAM_FAILURES) throw error;
      }
      await sleep(RECONNECT_MS, signal);
    }
  }

  /** @param {string} id @param {AbortSignal} signal @returns {Promise<Agent>} */
  const fetchAgent = (id, signal) => retry((callSignal) => client.getAgent(id, callSignal), signal);

  /** @param {{ questionId: string, runId: string }} question */
  const questionKey = (question) => JSON.stringify([question.runId, question.questionId]);

  /** @param {Agent} agent @returns {Set<string>} */
  const openQuestionKeys = (agent) => new Set((agent.openQuestions ?? []).map(questionKey));

  /**
   * Posts one answer. After an ambiguous failure it refreshes the agent before retrying,
   * and returns the refreshed agent when that question is no longer open.
   * @param {string} agentId @param {string} runId @param {string} questionId @param {string} answer @param {AbortSignal} signal
   * @returns {Promise<Agent | null>}
   */
  async function replyTo(agentId, runId, questionId, answer, signal) {
    let failures = 0;
    let recheck = false;
    for (;;) {
      if (signal.aborted) throw new Cancelled();
      if (recheck) {
        const latest = await fetchAgent(agentId, signal);
        const open = latest.openQuestions ?? [];
        if (latest.status !== "needs_input" || !open.some((q) => q.questionId === questionId && q.runId === runId)) return latest;
        recheck = false;
      }
      try {
        await client.reply(agentId, questionId, answer, signal);
        return null;
      } catch (error) {
        if (error instanceof Cancelled) throw error;
        if (signal.aborted) throw new Cancelled();
        if (permanent(error)) {
          if (error instanceof BackstageError && error.status === 409) {
            const latest = await fetchAgent(agentId, signal);
            const open = latest.openQuestions ?? [];
            if (latest.status !== "needs_input" || !open.some((q) => q.questionId === questionId && q.runId === runId)) return latest;
          }
          throw error;
        }
        if (++failures > MAX_STREAM_FAILURES) throw error;
        recheck = true;
      }
      await sleep(RECONNECT_MS, signal);
    }
  }

  /**
   * Sends the answers saved on the session. An answer leaves the state file only after
   * Backstage accepts it, so a restart or a Backstage outage never loses it.
   * @param {Session} session @param {AbortSignal} signal @param {Set<string>} [openKeys]
   * @returns {Promise<Set<string>>} keys of answers posted or already accepted by Backstage
   */
  async function flushAnswers(session, signal, openKeys) {
    /** @type {Set<string>} */
    const posted = new Set();
    let valid = openKeys;
    for (;;) {
      const entry = session.pendingAnswers?.[0];
      if (!entry) break;
      if (signal.aborted) throw new Cancelled();
      const key = questionKey(entry);
      if (!valid || valid.has(key)) {
        const refreshed = await replyTo(/** @type {string} */ (session.agentId), entry.runId, entry.questionId, entry.answer, signal);
        if (refreshed) valid = refreshed.status === "needs_input" ? openQuestionKeys(refreshed) : new Set();
        posted.add(key);
      }
      const remaining = (session.pendingAnswers ?? []).filter((answer) => questionKey(answer) !== key);
      session.pendingAnswers = remaining.length > 0 ? remaining : null;
      store.save(session);
      if (signal.aborted) throw new Cancelled();
    }
    return posted;
  }

  /**
   * Shows the open questions as one T3 question and posts each answer.
   * @param {Session} session @param {string} agentId @param {Agent} agent @param {AbortSignal} signal @param {Set<string>} [answered]
   * @returns {Promise<{ result: "answered" | "dismissed", answered: Set<string> }>}
   */
  async function ask(session, agentId, agent, signal, answered = new Set()) {
    const questions = (agent.openQuestions ?? []).filter((q) => !answered.has(questionKey(q)));
    if (questions.length === 0) {
      if (session.pendingAnswers) {
        session.pendingAnswers = null;
        store.save(session);
      }
      return { result: "answered", answered: new Set() };
    }
    if (signal.aborted) throw new Cancelled();
    const properties = Object.fromEntries(
      questions.map((q, index) => [
        q.questionId,
        {
          type: "string",
          title: questions.length === 1 ? "Cloud agent" : `Question ${index + 1}`,
          description: q.question,
          ...(q.options?.length ? { enum: q.options } : {}),
        },
      ]),
    );
    const response = await unlessAborted(
      acp().request("elicitation/create", {
        sessionId: session.id,
        mode: "form",
        message: questions.length === 1 ? questions[0].question : `The cloud agent asks ${questions.length} questions.`,
        requestedSchema: { type: "object", properties, required: Object.keys(properties) },
      }),
      signal,
    );
    if (!isRecord(response) || response.action !== "accept") return { result: "dismissed", answered: new Set() };
    /** @type {Record<string, unknown>} */
    const content = isRecord(response.content) ? response.content : {};
    /** @type {PendingAnswers} */
    const answers = [];
    for (const q of questions) {
      const answer = content[q.questionId];
      if (answer !== undefined && answer !== null && String(answer).trim()) {
        answers.push({ questionId: q.questionId, runId: q.runId, answer: String(answer) });
      }
    }
    if (answers.length === 0) return { result: "answered", answered: new Set() };
    session.pendingAnswers = answers;
    store.save(session);
    return { result: "answered", answered: await flushAnswers(session, signal, openQuestionKeys(agent)) };
  }

  /**
   * Sends saved answers for an agent that needs input, or asks T3 for the open questions.
   * @param {Session} session @param {string} agentId @param {Agent} agent @param {AbortSignal} signal @param {Set<string>} [answered]
   * @returns {Promise<{ result: "answered" | "dismissed", answered: Set<string> }>}
   */
  async function needsInput(session, agentId, agent, signal, answered = new Set()) {
    /** @type {Set<string>} */
    const handled = new Set();
    let current = agent;
    if (session.pendingAnswers) {
      if (current.status !== "needs_input") {
        session.pendingAnswers = null;
        store.save(session);
      } else {
        const open = new Set((current.openQuestions ?? []).map(questionKey));
        const posted = await flushAnswers(session, signal, open);
        for (const key of posted) handled.add(key);
        if (posted.size > 0) current = await fetchAgent(agentId, signal);
      }
    }
    if (current.status === "needs_input") {
      const asked = await ask(session, agentId, current, signal, new Set([...answered, ...handled]));
      for (const key of asked.answered) handled.add(key);
      return { result: asked.result, answered: handled };
    }
    return { result: "answered", answered: handled };
  }

  /**
   * Shows the agent's events until it reaches a terminal status.
   * @param {Session} session @param {Agent} agent @param {boolean} awaitingRun a message or answer was just sent, so the agent's current terminal status is stale
   * @param {AbortSignal} signal @param {Set<string>} [answeredQuestions] questions already answered in this turn
   * @returns {Promise<PromptResult>}
   */
  async function follow(session, agent, awaitingRun, signal, answeredQuestions = new Set()) {
    const agentId = agent.id;
    const answered = new Set(answeredQuestions);
    let failures = 0;
    let tailRead = false;
    let checkStatus = false;
    /** @param {Agent} latest @returns {Promise<PromptResult | null>} */
    async function handleNeedsInput(latest) {
      const open = openQuestionKeys(latest);
      const asksSomethingNew = [...open].some((key) => !answered.has(key));
      if (latest.status === "needs_input" && (!awaitingRun || asksSomethingNew)) {
        const response = await needsInput(session, agentId, latest, signal, answered);
        if (response.result === "dismissed") return waiting(session, agentId);
        for (const key of response.answered) answered.add(key);
        awaitingRun = true;
      } else if (latest.status !== "needs_input" && session.pendingAnswers) {
        session.pendingAnswers = null;
        store.save(session);
      }
      return null;
    }
    const initial = await handleNeedsInput(agent);
    if (initial) return initial;
    for (;;) {
      try {
        if (checkStatus) {
          checkStatus = false;
          const outcome = await handleNeedsInput(await fetchAgent(agentId, signal));
          if (outcome) return outcome;
        }
        for await (const envelope of client.events(agentId, session.stream.lastSeq, signal)) {
          const result = step(session.stream, envelope);
          if (result.state === session.stream) continue;
          session.stream = result.state;
          store.save(session);
          failures = 0;
          awaitingRun = false;
          tailRead = false;
          for (const update of result.updates) show(session, update);
          if (result.signal?.type === "needs_input") {
            const current = await fetchAgent(agentId, signal);
            const response = await needsInput(session, agentId, current, signal, answered);
            if (response.result === "dismissed") return waiting(session, agentId);
            for (const key of response.answered) answered.add(key);
            awaitingRun = true;
          } else if (result.signal?.type === "terminal") {
            return finish(session, await fetchAgent(agentId, signal));
          }
        }
        const latest = await fetchAgent(agentId, signal);
        const outcome = await handleNeedsInput(latest);
        if (outcome) return outcome;
        if (TERMINAL_STATUSES.has(latest.status) && !awaitingRun) {
          if (tailRead) return finish(session, latest);
          tailRead = true;
          continue;
        }
      } catch (error) {
        if (signal.aborted || error instanceof Cancelled) throw new Cancelled();
        if (permanent(error)) throw error;
        if (++failures > MAX_STREAM_FAILURES) throw error;
        checkStatus = true;
      }
      if (signal.aborted) throw new Cancelled();
      await sleep(RECONNECT_MS, signal);
      checkStatus = true;
    }
  }

  /** T3 lists a PR on a thread only once it is linked; a failed link must not fail the run. */
  async function linkPullRequest(/** @type {Session} */ session, /** @type {string | null} */ url) {
    if (url === null || url === session.linkedPrUrl || session.t3 === null) return;
    try {
      await callT3Tool(session.t3, "link_pull_request", { url });
      session.linkedPrUrl = url;
      store.save(session);
    } catch (error) {
      process.stderr.write(`cloud-agent-acp could not link ${url} in T3: ${/** @type {Error} */ (error).message}\n`);
      note(session, `Could not link ${url} to this thread in T3.\n`);
    }
  }

  /** @param {Session} session @param {Agent} agent @returns {Promise<PromptResult>} */
  async function finish(session, agent) {
    if (session.pendingAnswers) {
      session.pendingAnswers = null;
      store.save(session);
    }
    await linkPullRequest(session, prUrlOf(agent, session.stream.lastRun));
    const error = errorOf(session.stream.statusError, session.stream.lastRun);
    show(session, finalSummary(agent, session.stream.lastRun, session.stream.statusError));
    if (agent.status === "failed") {
      throw new RpcError(-32603, `Cloud agent ${agent.id} failed: ${error ?? "see the thread"}`);
    }
    return { stopReason: agent.status === "stopped" ? "cancelled" : "end_turn" };
  }

  /** @param {Session} session @param {string} agentId @returns {PromptResult} */
  function waiting(session, agentId) {
    show(session, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Cloud agent ${agentId} still needs input. Send a message to this thread to answer it.` },
    });
    return { stopReason: "end_turn" };
  }

  /** @param {Session} session @param {ContentBlock[]} blocks @param {AbortSignal} signal @returns {Promise<PromptResult>} */
  async function prompt(session, blocks, signal) {
    const text = userRequest(blocks);
    if (session.agentId === null) {
      const brief = parseBrief(text);
      const { repo, base } = resolveTarget(brief, config, session.cwd);
      const agent = await client.createAgent({
        repo,
        base,
        ...(brief.branch ? { branch: brief.branch } : {}),
        prompt: brief.prompt,
        title: brief.prompt.split("\n")[0].slice(0, 80),
        ...modelFields(session.modelId),
        parent: { source: "t3", label: session.id },
      });
      session.agentId = agent.id;
      store.save(session);
      if (signal.aborted) {
        await client.stop(agent.id);
        throw new Cancelled();
      }
      note(session, `Cloud agent ${agent.id} created for ${repo} (base ${base}).\n`);
      return follow(session, agent, false, signal);
    }
    const agent = await fetchAgent(session.agentId, signal);
    if (text.startsWith(RESUME_PROMPT)) return follow(session, agent, false, signal);
    if (agent.status === "needs_input") {
      const open = agent.openQuestions ?? [];
      const originalKeys = openQuestionKeys(agent);
      /** @type {Set<string>} */
      const answered = new Set();
      let current = agent;
      if (open.length > 0) {
        const saved = [...(session.pendingAnswers ?? [])];
        if (saved.length > 0) {
          const posted = await flushAnswers(session, signal, originalKeys);
          for (const key of posted) answered.add(key);
          if (posted.size > 0) {
            current = await fetchAgent(session.agentId, signal);
            if (current.status !== "needs_input") return follow(session, current, true, signal, answered);
          }
        }
        const stillOpen = (current.openQuestions ?? []).filter(
          (q) => originalKeys.has(questionKey(q)) && !answered.has(questionKey(q)),
        );
        if (stillOpen.length > 0) {
          session.pendingAnswers = stillOpen.map((q) => ({ questionId: q.questionId, runId: q.runId, answer: text }));
          store.save(session);
          for (const key of await flushAnswers(session, signal)) answered.add(key);
        }
      } else if (session.pendingAnswers) {
        session.pendingAnswers = null;
        store.save(session);
      }
      return follow(session, current, true, signal, answered);
    }
    if (TERMINAL_STATUSES.has(agent.status)) {
      await client.message(agent.id, text);
      return follow(session, agent, true, signal);
    }
    note(session, `Cloud agent ${agent.id} is ${agent.status}; Backstage takes a message only between runs, so this one was not sent.\n`);
    return follow(session, agent, false, signal);
  }

  /** @param {Session} session @param {ContentBlock[]} blocks @returns {Promise<PromptResult>} */
  async function runTurn(session, blocks) {
    if (session.turn) throw new RpcError(-32600, `Session ${session.id} already has a running prompt`);
    const turn = new AbortController();
    session.turn = turn;
    try {
      const result = await prompt(session, blocks, turn.signal);
      return turn.signal.aborted ? { stopReason: "cancelled" } : result;
    } catch (error) {
      if (error instanceof Cancelled || turn.signal.aborted) return { stopReason: "cancelled" };
      throw error;
    } finally {
      session.turn = null;
    }
  }

  /** T3's Stop sends session/cancel; it stops the cloud agent, not only the turn. */
  async function cancel(/** @type {Session} */ session) {
    session.turn?.abort();
    if (session.pendingAnswers) {
      session.pendingAnswers = null;
      store.save(session);
    }
    if (session.agentId === null) return;
    note(session, `Stopping cloud agent ${session.agentId}.\n`);
    try {
      await client.stop(session.agentId);
    } catch (error) {
      process.stderr.write(`cloud-agent-acp stop failed: ${/** @type {Error} */ (error).message}\n`);
    }
  }

  return {
    /** @param {string} name @param {unknown} input */
    async onRequest(name, input) {
      const { method, params } = acpRequest(name, input);
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
            },
            authMethods: [],
            agentInfo: { name: "cloud-agent-acp", title: "Cloud agent", version: VERSION },
          };
        case "session/new": {
          /** @type {Session} */
          const session = {
            id: `cas-${randomUUID()}`,
            cwd: params.cwd ?? process.cwd(),
            modelId: config.defaultModel,
            agentId: null,
            stream: initialStreamState(),
            linkedPrUrl: null,
            pendingAnswers: null,
            turn: null,
            t3: t3McpEndpoint(params.mcpServers),
          };
          sessions.set(session.id, session);
          store.save(session);
          return { sessionId: session.id, models: models(session.modelId) };
        }
        case "session/load": {
          const id = params.sessionId;
          const record = store.load(id);
          if (!record) throw new RpcError(-32602, `Unknown session ${id}`);
          sessions.set(id, {
            ...record,
            linkedPrUrl: record.linkedPrUrl ?? null,
            pendingAnswers: record.pendingAnswers ?? null,
            id,
            turn: null,
            t3: t3McpEndpoint(params.mcpServers),
          });
          return { models: models(record.modelId) };
        }
        case "session/set_model": {
          const session = sessionOf(params.sessionId);
          modelFields(params.modelId);
          session.modelId = params.modelId;
          store.save(session);
          return {};
        }
        case "session/prompt":
          return runTurn(sessionOf(params.sessionId), params.prompt);
        case "session/close":
          sessions.get(params.sessionId)?.turn?.abort();
          sessions.delete(params.sessionId);
          return {};
        case "authenticate":
        case "session/set_mode":
          return {};
        default:
          throw new RpcError(-32601, `Method not found: ${name}`);
      }
    },
    /** @param {string} name @param {unknown} input */
    onNotification(name, input) {
      const notification = acpNotification(name, input);
      if (notification === null) return;
      const session = sessions.get(notification.params.sessionId);
      if (session) void cancel(session);
    },
  };
}
