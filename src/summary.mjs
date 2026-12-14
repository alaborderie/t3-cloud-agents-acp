// @ts-check
// Builds the final ACP message for a finished cloud agent turn.

/**
 * @typedef {import("./mapping.mjs").AgentStatus} AgentStatus
 * @typedef {import("./mapping.mjs").AgentMessageChunk} AgentMessageChunk
 * @typedef {import("./mapping.mjs").RunFinished} RunFinished
 */

/** @param {string} text @returns {AgentMessageChunk} */
const message = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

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

/**
 * The last message of the turn, which T3 delivers to the parent thread as the result.
 * @param {{ id: string, status: AgentStatus, branch?: string, prUrl?: string | null }} agent
 * @param {RunFinished | null} lastRun
 * @param {string | null} [statusError]
 * @returns {AgentMessageChunk}
 */
export function finalSummary(agent, lastRun, statusError) {
  const prUrl = prUrlOf(agent, lastRun);
  const branch = agent.branch ?? lastRun?.branch;
  const error = errorOf(statusError, lastRun);
  const lines = [`Cloud agent ${agent.id} ${agent.status}.`];
  if (branch) lines.push(`Branch: ${branch}`);
  lines.push(`PR: ${prUrl ?? "none"}`);
  if (agent.status !== "succeeded" && error) lines.push(`Error: ${error}`);
  return message(lines.join("\n"));
}
