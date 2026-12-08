// @ts-check
// Calls T3's MCP tools from an ACP agent that T3 started.
import { isRecord } from "./acp.mjs";

/** @typedef {{ url: string, authorization: string }} T3McpEndpoint */

/**
 * T3 hands a local ACP command its MCP server as a stdio bridge process whose environment
 * names the HTTP endpoint, at session/new and again at session/load.
 * @param {unknown} servers @returns {T3McpEndpoint | null}
 */
export function t3McpEndpoint(servers) {
  /** @type {unknown[]} */
  const list = Array.isArray(servers) ? servers : [];
  for (const server of list) {
    /** @type {unknown[]} */
    const entries = isRecord(server) && Array.isArray(server.env) ? server.env : [];
    const env = Object.fromEntries(entries.map((e) => (isRecord(e) ? [String(e.name), e.value] : ["undefined", undefined])));
    if (typeof env.T3_ACP_MCP_ENDPOINT === "string") {
      return { url: env.T3_ACP_MCP_ENDPOINT, authorization: String(env.T3_ACP_MCP_AUTHORIZATION ?? "") };
    }
  }
  return null;
}

/**
 * Calls one tool over MCP streamable HTTP. Rejects on an HTTP, JSON-RPC, or tool error.
 * @param {T3McpEndpoint} endpoint @param {string} tool @param {unknown} args
 * @returns {Promise<unknown>} the tool's result, which the caller does not read
 */
export async function callT3Tool(endpoint, tool, args, timeoutMs = 15_000) {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: endpoint.authorization };
  /** @param {object} body @param {string | null} session */
  const post = async (body, session) => {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: session ? { ...headers, "mcp-session-id": session } : headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`T3 MCP returned ${res.status}: ${raw.slice(0, 300)}`);
    const json = raw.trimStart().startsWith("{")
      ? raw
      : raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
    /** @type {unknown} */
    const message = json ? JSON.parse(json) : null;
    const error = isRecord(message) ? message.error : undefined;
    if (error) throw new Error(`T3 MCP ${tool}: ${isRecord(error) ? error.message : undefined}`);
    return { session: res.headers.get("mcp-session-id") ?? session, result: isRecord(message) ? message.result : undefined };
  };
  const init = await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cloud-agent-acp", version: "1" } } }, null);
  await post({ method: "notifications/initialized" }, init.session);
  const { result } = await post({ id: 2, method: "tools/call", params: { name: tool, arguments: args } }, init.session);
  if (isRecord(result) && result.isError) {
    /** @type {unknown[]} */
    const content = Array.isArray(result.content) ? result.content : [];
    throw new Error(`T3 MCP ${tool}: ${content.map((c) => (isRecord(c) ? c.text ?? "" : "")).join(" ").slice(0, 300)}`);
  }
  return result;
}
