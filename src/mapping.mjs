// @ts-check
// Pure translation from Backstage agent events to ACP session updates.

/**
 * Backstage agent events, as docs/reference.md and test/fixtures/streams show them. Runner
 * events (`run.*`, `assistant.message`, `tool.*`, ...) use snake_case fields; the plugin's own
 * `agent.*` events use camelCase.
 * @typedef {"queued" | "running" | "needs_input" | "waiting" | "succeeded" | "failed" | "stopped"} AgentStatus
 *   `waiting` is a hub agent waiting on its children.
 * @typedef {"succeeded" | "failed" | "cancelled" | "needs_input"} RunStatus how one runner run ended
 * @typedef {{ type: "run.started", harness: string, model: string, effort: string, repo: string, base?: string, branch: string, runner_version?: string, harness_version?: string | null }} RunStartedEvent
 * @typedef {{ type: "assistant.message", text: string, parent_call_id?: string | null }} AssistantMessageEvent
 * @typedef {{ type: "tool.call", call_id: string, name: string, kind: string, input: unknown, parent_call_id?: string | null }} ToolCallEvent
 * @typedef {{ type: "tool.result", call_id: string, is_error: boolean, output: string, truncated?: boolean, parent_call_id?: string | null }} ToolResultEvent
 * @typedef {{ type: "question", question_id: string, question: string, options?: string[], blocking: boolean, source?: string }} QuestionEvent
 * @typedef {{ type: "usage", input_tokens: number, output_tokens: number, cached_input_tokens?: number, reasoning_tokens?: number, cost_usd?: number | null }} UsageEvent
 * @typedef {{ type: "rate_limit", status: string, window?: string | null, resets_at?: string | null, utilization?: number | null, message?: string | null }} RateLimitEvent
 * @typedef {{ type: "log", level: string, source: string, message: string }} LogEvent
 * @typedef {{ type: "run.finished", status: RunStatus, branch: string, pr_url?: string | null, error?: string | null, exit_code?: number, head_sha?: string, pushed?: boolean, duration_ms?: number }} RunFinishedEvent
 * @typedef {{ type: "agent.run_started", runId: string, reason: "initial" | "reply" | "message" }} AgentRunStartedEvent
 * @typedef {{ type: "agent.status", status: AgentStatus, error?: string | null }} AgentStatusEvent
 * @typedef {RunStartedEvent | AssistantMessageEvent | ToolCallEvent | ToolResultEvent | QuestionEvent | UsageEvent | RateLimitEvent | LogEvent | RunFinishedEvent | AgentRunStartedEvent | AgentStatusEvent} KnownAgentEvent
 * @typedef {{ type: string, [key: string]: unknown }} UnknownAgentEvent an event type the bridge ignores, such as `skills.ready` or `agent.wake`
 * @typedef {KnownAgentEvent | UnknownAgentEvent} AgentEvent
 * @typedef {{ seq: number, runId: string | null, event: AgentEvent }} AgentEnvelope
 *
 * The ACP session updates the bridge sends.
 * @typedef {{ type: "text", text: string }} TextContent
 * @typedef {"execute" | "read" | "edit" | "search" | "fetch" | "think" | "other"} ToolKind
 * @typedef {"pending" | "in_progress" | "completed" | "failed"} ToolCallStatus
 * @typedef {{ sessionUpdate: "agent_message_chunk", content: TextContent }} AgentMessageChunk
 * @typedef {{ sessionUpdate: "agent_thought_chunk", content: TextContent }} AgentThoughtChunk
 * @typedef {{ sessionUpdate: "tool_call", toolCallId: string, title: string, kind: ToolKind, status: ToolCallStatus, rawInput: unknown }} ToolCallUpdate
 * @typedef {{ sessionUpdate: "tool_call_update", toolCallId: string, status: ToolCallStatus, content: { type: "content", content: TextContent }[], rawOutput: unknown }} ToolCallUpdateUpdate
 * @typedef {{ sessionUpdate: "usage_update", used: number, size: number, cost?: { amount: number, currency: "USD" } }} UsageUpdate
 * @typedef {AgentMessageChunk | AgentThoughtChunk | ToolCallUpdate | ToolCallUpdateUpdate | UsageUpdate} SessionUpdate
 *
 * @typedef {{ status: RunStatus, branch: string, pr_url: string | null, error: string | null }} RunFinished
 * @typedef {{ lastSeq: number, lastRun: RunFinished | null, statusError: string | null, costUsd: number, lastStatus: { status: AgentStatus, runId: string | null } | null }} StreamState `lastStatus` is the agent's status at `lastSeq`, and the run that set it
 * @typedef {{ type: "needs_input" } | { type: "terminal", status: AgentStatus }} StreamSignal
 * @typedef {{ state: StreamState, updates: SessionUpdate[], signal: StreamSignal | null }} StepResult
 */

/** @type {ReadonlySet<AgentStatus>} */
export const TERMINAL_STATUSES = new Set(["succeeded", "failed", "stopped"]);

/** @type {Readonly<Record<KnownAgentEvent["type"], true>>} */
const KNOWN_EVENTS = {
  "run.started": true,
  "assistant.message": true,
  "tool.call": true,
  "tool.result": true,
  question: true,
  usage: true,
  rate_limit: true,
  log: true,
  "run.finished": true,
  "agent.run_started": true,
  "agent.status": true,
};

/** @param {AgentEvent} event @returns {event is KnownAgentEvent} */
const isKnownEvent = (event) => Object.hasOwn(KNOWN_EVENTS, event.type);

/** @type {Readonly<Record<string, ToolKind>>} */
const TOOL_KINDS = {
  shell: "execute",
  read: "read",
  edit: "edit",
  search: "search",
  web: "fetch",
  task: "think",
  mcp: "other",
  other: "other",
};

/** @returns {StreamState} */
export function initialStreamState(lastSeq = -1) {
  return { lastSeq, lastRun: null, statusError: null, costUsd: 0, lastStatus: null };
}

/** @param {string} text @returns {AgentMessageChunk} */
const message = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

/** @param {string} text @returns {AgentThoughtChunk} */
const thought = (text) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

/** @param {string | null} runId @param {string} callId */
const toolCallId = (runId, callId) => `${runId ?? "run"}:${callId}`;

/** @param {string} text */
const paragraph = (text) => (text.endsWith("\n\n") ? text : `${text.trimEnd()}\n\n`);

/** @param {unknown} value */
const oneLine = (value) => {
  const text = String(value ?? "").split("\n").find((line) => line.trim().length > 0) ?? "";
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
};

/** @param {string} name @param {unknown} input */
function toolTitle(name, input) {
  if (input && typeof input === "object") {
    const fields = /** @type {Record<string, unknown>} */ (input);
    for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
      const value = fields[key];
      if (typeof value === "string" && value.trim()) return oneLine(value);
    }
  }
  return name;
}

/**
 * Applies one envelope. Envelopes at or below `state.lastSeq` were already shown, so they
 * produce nothing; that makes a reconnect or a resume after restart safe to replay.
 * @param {StreamState} state
 * @param {AgentEnvelope} envelope
 * @returns {StepResult}
 */
export function step(state, envelope) {
  if (envelope.seq <= state.lastSeq) return { state, updates: [], signal: null };
  const next = { ...state, lastSeq: envelope.seq };
  const { runId } = envelope;
  const event = isKnownEvent(envelope.event) ? envelope.event : null;
  /** @type {SessionUpdate[]} */
  const updates = [];
  /** @type {StreamSignal | null} */
  let signal = null;

  switch (event?.type) {
    case "run.started":
      next.statusError = null;
      updates.push(
        thought(
          `Cloud run started: ${event.harness} ${event.model} (${event.effort}) on ${event.repo}, branch ${event.branch}.\n`,
        ),
      );
      break;
    case "assistant.message":
      updates.push(event.parent_call_id ? thought(paragraph(event.text)) : message(paragraph(event.text)));
      break;
    case "tool.call":
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: toolCallId(runId, event.call_id),
        title: toolTitle(event.name, event.input),
        kind: TOOL_KINDS[event.kind] ?? "other",
        status: "in_progress",
        rawInput: event.input,
      });
      break;
    case "tool.result":
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: toolCallId(runId, event.call_id),
        status: event.is_error ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: event.output } }],
        rawOutput: event.output,
      });
      break;
    case "question":
      if (!event.blocking) {
        updates.push(thought(`Question (the agent continues with its default): ${event.question}\n`));
      }
      break;
    case "usage": {
      next.costUsd = state.costUsd + (event.cost_usd ?? 0);
      updates.push({
        sessionUpdate: "usage_update",
        used: event.input_tokens + event.output_tokens,
        size: 0,
        ...(next.costUsd > 0 ? { cost: { amount: next.costUsd, currency: "USD" } } : {}),
      });
      break;
    }
    case "rate_limit":
      if (event.status !== "allowed") {
        const resets = event.resets_at ? ` Resets at ${event.resets_at}.` : "";
        updates.push(thought(`Rate limit ${event.status}: ${event.message ?? event.window ?? ""}.${resets}\n`));
      }
      break;
    case "log":
      if (event.level !== "info") updates.push(thought(`[${event.source} ${event.level}] ${event.message}\n`));
      break;
    case "run.finished":
      next.lastRun = {
        status: event.status,
        branch: event.branch,
        pr_url: event.pr_url ?? null,
        error: event.error ?? null,
      };
      // This run's own error replaces any plugin-decided error from an earlier run.
      next.statusError = null;
      break;
    case "agent.run_started":
      next.statusError = null;
      if (event.reason !== "initial") updates.push(thought(`New cloud run started (${event.reason}).\n`));
      break;
    case "agent.status":
      next.lastStatus = { status: event.status, runId };
      // The plugin decides some failures itself (the Job could not start, or the pod
      // vanished) and sends them only here, without a run.finished.
      next.statusError = event.status === "failed" ? event.error ?? null : null;
      if (event.status === "needs_input") signal = { type: "needs_input" };
      else if (TERMINAL_STATUSES.has(event.status)) signal = { type: "terminal", status: event.status };
      break;
    default:
      break;
  }
  return { state: next, updates, signal };
}

/**
 * @param {{ prUrl?: string | null }} agent @param {RunFinished | null} lastRun
 * @returns {string | null}
 */
export const prUrlOf = (agent, lastRun) => agent.prUrl ?? lastRun?.pr_url ?? null;

/**
 * The error to show for a failed run: one the plugin decided in `agent.status`, else the
 * one a `run.finished` carried.
 * @param {string | null | undefined} statusError
 * @param {RunFinished | null} lastRun
 * @returns {string | null}
 */
export const errorOf = (statusError, lastRun) => statusError ?? lastRun?.error ?? null;

/** Compares whole micro-dollars, so a sum such as 0.1 + 0.2 is not over a 0.3 budget. @param {number} usd */
const microUsd = (usd) => Math.round(usd * 1e6);

/** @param {number} costUsd @param {number | null} budgetUsd */
export const overBudget = (costUsd, budgetUsd) => budgetUsd !== null && microUsd(costUsd) > microUsd(budgetUsd);

/**
 * The final message's line for an agent over its budget. It shows cents, or as many more digits
 * as it takes for the cost to read as more than the budget.
 * @param {AgentStatus} status @param {number} costUsd @param {number} budgetUsd
 */
function budgetLine(status, costUsd, budgetUsd) {
  let digits = 2;
  while (digits < 6 && (Number(budgetUsd.toFixed(digits)) !== budgetUsd || Number(costUsd.toFixed(digits)) <= budgetUsd)) digits++;
  // A run can end on its own before the stop reaches it.
  const ended = status === "stopped" ? "stopped" : "finished";
  return `Budget: ${ended} at $${costUsd.toFixed(digits)}, over the $${budgetUsd.toFixed(digits)} budget.`;
}

/**
 * The last message of the turn, which T3 delivers to the parent thread as the result.
 * @param {{ id: string, status: AgentStatus, branch?: string, prUrl?: string | null }} agent
 * @param {RunFinished | null} lastRun
 * @param {string | null} [statusError]
 * @param {number} [costUsd]
 * @param {number | null} [budgetUsd]
 */
export function finalSummary(agent, lastRun, statusError, costUsd = 0, budgetUsd = null) {
  const prUrl = prUrlOf(agent, lastRun);
  const branch = agent.branch ?? lastRun?.branch;
  const error = errorOf(statusError, lastRun);
  const lines = [`Cloud agent ${agent.id} ${agent.status}.`];
  if (branch) lines.push(`Branch: ${branch}`);
  lines.push(`PR: ${prUrl ?? "none"}`);
  if (budgetUsd !== null && overBudget(costUsd, budgetUsd)) lines.push(budgetLine(agent.status, costUsd, budgetUsd));
  if (agent.status !== "succeeded" && error) lines.push(`Error: ${error}`);
  return message(lines.join("\n"));
}
