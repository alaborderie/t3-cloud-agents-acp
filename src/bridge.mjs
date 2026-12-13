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
 * @typedef {{ cwd: string, modelId: string, agentId: string | null, stream: StreamState, linkedPrUrl: string | null }} SessionRecord
 * @typedef {SessionRecord & { id: string, turn: AbortController | null, t3: T3McpEndpoint | null }} Session
 * @typedef {{ questionId: string, runId: string, text: string }} Answer
 * @typedef {{ stopReason: "end_turn" | "cancelled" }} PromptResult
 */

const VERSION = "0.1.0";
// T3 sends this prompt after a restart cut a turn short; it is not a message for the agent.
const RESUME_PROMPT = "Continue where you left off.";
const RECONNECT_MS = 1_000;
const MAX_STREAM_FAILURES = 30;

class Cancelled extends Error {}

/**
 * Backstage or T3 refused the call; any other failure can be an outage, such as a deploy. A 409
 * means another call answered the question first, so the next read of the agent settles it.
 * @param {unknown} error
 */
const isRefusal = (error) =>
  error instanceof RpcError || (error instanceof BackstageError && error.status >= 400 && error.status < 500 && error.status !== 409);

/** @param {number} ms @param {AbortSignal} signal */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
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
      fs.mkdirSync(dir, { recursive: true });
      /** @type {SessionRecord} */
      const record = { cwd: session.cwd, modelId: session.modelId, agentId: session.agentId, stream: session.stream, linkedPrUrl: session.linkedPrUrl };
      const tmp = `${file(session.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record));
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

  /** Reads the agent, waiting out an outage. @param {string} agentId @param {AbortSignal} signal @returns {Promise<Agent>} */
  async function readAgent(agentId, signal) {
    for (let failures = 0; ; ) {
      try {
        const agent = await client.getAgent(agentId);
        if (signal.aborted) throw new Cancelled();
        return agent;
      } catch (error) {
        if (signal.aborted || isRefusal(error) || ++failures > MAX_STREAM_FAILURES) throw error;
      }
      await sleep(RECONNECT_MS, signal);
      if (signal.aborted) throw new Cancelled();
    }
  }

  /**
   * Shows the open questions as one T3 question.
   * @returns {Promise<Answer[] | "dismissed">}
   */
  async function ask(/** @type {Session} */ session, /** @type {string} */ agentId, /** @type {AbortSignal} */ signal) {
    const agent = await client.getAgent(agentId);
    const questions = agent.status === "needs_input" ? agent.openQuestions ?? [] : [];
    if (questions.length === 0) return [];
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
    if (!isRecord(response) || response.action !== "accept") return "dismissed";
    /** @type {Record<string, unknown>} */
    const content = isRecord(response.content) ? response.content : {};
    return questions
      .map((q) => ({ questionId: q.questionId, runId: q.runId, text: String(content[q.questionId] ?? "") }))
      .filter((answer) => answer.text.trim());
  }

  /**
   * Posts the answers whose question is still open. A failed reply can have reached Backstage,
   * so a retry reads the agent again first. A later run can reuse a question id.
   * @param {string} agentId @param {Answer[]} answers @param {AbortSignal} signal
   */
  async function sendAnswers(agentId, answers, signal) {
    const { status, openQuestions = [] } = await client.getAgent(agentId);
    if (status !== "needs_input") return;
    for (const { questionId, runId, text } of answers) {
      if (signal.aborted) throw new Cancelled();
      if (openQuestions.some((q) => q.questionId === questionId && q.runId === runId)) await client.reply(agentId, questionId, text);
    }
  }

  /**
   * Shows the agent's events until it reaches a terminal status.
   * @param {Session} session @param {Agent} agent @param {boolean} awaitingRun a message or answer was just sent, so the agent's current terminal status is stale
   * @param {AbortSignal} signal @param {Answer[] | null} [answers] answers to the open questions that Backstage does not have yet
   * @returns {Promise<PromptResult>}
   */
  async function follow(session, agent, awaitingRun, signal, answers = null) {
    const agentId = agent.id;
    let failures = 0;
    let tailRead = false;
    // The stream sends needs_input only once, so this stays set until Backstage has the answers.
    let needsInput = agent.status === "needs_input" && !awaitingRun;
    /** Asks unless the answers are known, then sends them. @returns {Promise<boolean>} false when the user dismissed the question */
    const settleInput = async () => {
      if (answers === null) {
        const asked = await ask(session, agentId, signal);
        if (asked === "dismissed") return false;
        answers = asked;
      }
      await sendAnswers(agentId, answers, signal);
      answers = null;
      needsInput = false;
      awaitingRun = true;
      failures = 0;
      return true;
    };
    for (;;) {
      try {
        if (needsInput && !(await settleInput())) return waiting(session, agentId);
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
            needsInput = true;
            if (!(await settleInput())) return waiting(session, agentId);
          } else if (result.signal?.type === "terminal") {
            return finish(session, await client.getAgent(agentId));
          }
        }
        const latest = await client.getAgent(agentId);
        if (TERMINAL_STATUSES.has(latest.status) && !awaitingRun) {
          if (tailRead) return finish(session, latest);
          tailRead = true;
          continue;
        }
      } catch (error) {
        if (signal.aborted || error instanceof Cancelled) throw new Cancelled();
        if (isRefusal(error)) throw error;
        if (++failures > MAX_STREAM_FAILURES) throw error;
      }
      if (signal.aborted) throw new Cancelled();
      await sleep(RECONNECT_MS, signal);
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
    const agent = await readAgent(session.agentId, signal);
    if (text.startsWith(RESUME_PROMPT)) return follow(session, agent, false, signal);
    if (agent.status === "needs_input") {
      const answers = (agent.openQuestions ?? []).map(({ questionId, runId }) => ({ questionId, runId, text }));
      return follow(session, agent, false, signal, answers);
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
          sessions.set(id, { ...record, linkedPrUrl: record.linkedPrUrl ?? null, id, turn: null, t3: t3McpEndpoint(params.mcpServers) });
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
