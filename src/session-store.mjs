// @ts-check
// Persists each session so session/load can resume after a restart.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * @typedef {import("./mapping.mjs").StreamState} StreamState
 * @typedef {import("./t3-mcp.mjs").T3McpEndpoint} T3McpEndpoint
 * @typedef {{ cwd: string, modelId: string, cloudAgentId: string | null, stream: StreamState, linkedPrUrl: string | null }} SessionRecord
 * @typedef {SessionRecord & { id: string, turn: AbortController | null, t3: T3McpEndpoint | null }} Session
 */

/** @param {string} stateDir */
export function sessionStore(stateDir) {
  const dir = path.join(stateDir, "sessions");
  const file = (/** @type {string} */ id) => path.join(dir, `${encodeURIComponent(id)}.json`);
  return {
    /** @param {string} id @returns {SessionRecord | null} */
    load(id) {
      if (!fs.existsSync(file(id))) return null;
      // Records saved before the field was renamed still carry `agentId`.
      const stored = /** @type {{ cwd: string, modelId: string, cloudAgentId?: string | null, agentId?: string | null, stream: StreamState, linkedPrUrl?: string | null }} */ (
        JSON.parse(fs.readFileSync(file(id), "utf8"))
      );
      return {
        cwd: stored.cwd,
        modelId: stored.modelId,
        cloudAgentId: stored.cloudAgentId ?? stored.agentId ?? null,
        stream: stored.stream,
        linkedPrUrl: stored.linkedPrUrl ?? null,
      };
    },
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
