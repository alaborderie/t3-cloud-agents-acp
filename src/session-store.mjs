// @ts-check
// Keeps each T3 session on disk, so a restarted bridge follows the same cloud agent.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * @typedef {import("./mapping.mjs").StreamState} StreamState
 * @typedef {import("./t3-mcp.mjs").T3McpEndpoint} T3McpEndpoint
 * @typedef {{ cwd: string, modelId: string, cloudAgentId: string | null, stream: StreamState, linkedPrUrl: string | null }} SessionRecord
 * @typedef {SessionRecord & { id: string, turn: AbortController | null, t3: T3McpEndpoint | null }} Session
 * @typedef {Omit<SessionRecord, "cloudAgentId"> & { agentId: string | null }} SessionFile
 *   the JSON on disk. It names the cloud agent's id `agentId`; renaming that key would lose the
 *   agent of every session already saved.
 */

/** @param {string} stateDir */
export function sessionStore(stateDir) {
  const dir = path.join(stateDir, "sessions");
  const file = (/** @type {string} */ id) => path.join(dir, `${encodeURIComponent(id)}.json`);
  return {
    /** @param {string} id @returns {SessionRecord | null} */
    load(id) {
      if (!fs.existsSync(file(id))) return null;
      /** @type {SessionFile} */
      const { agentId, ...rest } = JSON.parse(fs.readFileSync(file(id), "utf8"));
      return { ...rest, cloudAgentId: agentId };
    },
    /** @param {Session} session */
    save(session) {
      fs.mkdirSync(dir, { recursive: true });
      /** @type {SessionFile} */
      const record = { cwd: session.cwd, modelId: session.modelId, agentId: session.cloudAgentId, stream: session.stream, linkedPrUrl: session.linkedPrUrl };
      const tmp = `${file(session.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, file(session.id));
    },
  };
}
