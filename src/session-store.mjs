// @ts-check
// Persists each ACP session between bridge processes.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * @typedef {import("./mapping.mjs").StreamState} StreamState
 * @typedef {import("./t3-mcp.mjs").T3McpEndpoint} T3McpEndpoint
 * @typedef {{ cwd: string, modelId: string, cloudAgentId: string | null, stream: StreamState, linkedPrUrl: string | null }} SessionRecord
 * @typedef {SessionRecord & { id: string, turn: AbortController | null, t3: T3McpEndpoint | null }} Session
 * @typedef {{ cwd: string, modelId: string, cloudAgentId?: string | null, agentId?: string | null, stream: StreamState, linkedPrUrl: string | null }} StoredSessionRecord
 */

/** @param {string} text @returns {SessionRecord} */
function parseRecord(text) {
  const stored = /** @type {StoredSessionRecord} */ (JSON.parse(text));
  const { agentId, ...record } = stored;
  return {
    cwd: record.cwd,
    modelId: record.modelId,
    cloudAgentId: record.cloudAgentId !== undefined ? record.cloudAgentId : agentId ?? null,
    stream: record.stream,
    linkedPrUrl: record.linkedPrUrl,
  };
}

/** @param {string} stateDir */
export function sessionStore(stateDir) {
  const dir = path.join(stateDir, "sessions");
  const file = (/** @type {string} */ id) => path.join(dir, `${encodeURIComponent(id)}.json`);
  return {
    /** @param {string} id @returns {SessionRecord | null} */
    load: (id) => (fs.existsSync(file(id)) ? parseRecord(fs.readFileSync(file(id), "utf8")) : null),
    /** @param {Session} session */
    save(session) {
      fs.mkdirSync(dir, { recursive: true });
      /** @type {SessionRecord} */
      const record = { cwd: session.cwd, modelId: session.modelId, cloudAgentId: session.cloudAgentId, stream: session.stream, linkedPrUrl: session.linkedPrUrl };
      const tmp = `${file(session.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, file(session.id));
    },
  };
}
