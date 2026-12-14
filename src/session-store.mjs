// @ts-check
// Persists each session's cloud agent id and event cursor so ACP reload can resume it.
/** @import { StreamState } from "./mapping.mjs" */
/** @import { T3McpEndpoint } from "./t3-mcp.mjs" */
import * as fs from "node:fs";
import * as path from "node:path";

/**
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
      /** @type {{ cwd: string, modelId: string, cloudAgentId?: string | null, agentId?: string | null, stream: StreamState, linkedPrUrl: string | null }} */
      const saved = JSON.parse(fs.readFileSync(file(id), "utf8"));
      const { agentId, ...record } = saved;
      return { ...record, cloudAgentId: saved.cloudAgentId ?? agentId ?? null };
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
