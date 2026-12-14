// @ts-check
// Persists sessions under the configured state directory.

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
    load: (id) => {
      if (!fs.existsSync(file(id))) return null;
      const stored = JSON.parse(fs.readFileSync(file(id), "utf8"));
      // Older session files stored this id as `agentId`.
      const { agentId, ...record } = stored;
      return { ...record, cloudAgentId: record.cloudAgentId ?? agentId ?? null };
    },
    /** @param {Session} session */
    save(session) {
      fs.mkdirSync(dir, { recursive: true });
      /** @type {SessionRecord} */
      const record = {
        cwd: session.cwd,
        modelId: session.modelId,
        cloudAgentId: session.cloudAgentId,
        stream: session.stream,
        linkedPrUrl: session.linkedPrUrl,
      };
      const tmp = `${file(session.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, file(session.id));
    },
  };
}
