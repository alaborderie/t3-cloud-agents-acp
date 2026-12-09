// @ts-check
// Newline-delimited JSON-RPC 2.0 over stdio, both directions.
import * as readline from "node:readline";

/**
 * @typedef {{ jsonrpc?: string, id?: string | number | null, method?: string, params?: unknown, result?: unknown, error?: { code: number, message: string } }} JsonRpcMessage
 * @typedef {{
 *   onRequest: (method: string, params: unknown) => Promise<unknown>,
 *   onNotification: (method: string, params: unknown) => void,
 * }} Handlers
 *
 * Prompt content T3 sends. The bridge advertises no image or audio support.
 * @typedef {{ type: "text", text: string }} TextBlock
 * @typedef {{ type: "resource_link", uri: string, name: string }} ResourceLinkBlock
 * @typedef {{ type: "resource", resource: { uri: string, text?: string, blob?: string, mimeType?: string } }} ResourceBlock
 * @typedef {TextBlock | ResourceLinkBlock | ResourceBlock} ContentBlock
 *
 * The ACP requests the bridge serves, as `acpRequest` narrows them. The bridge reads nothing
 * from the params of `initialize`, `authenticate`, and `session/set_mode`.
 * @typedef {{ method: "initialize" | "authenticate" | "session/set_mode", params: {} }} NoParamsRequest
 * @typedef {{ method: "session/new", params: { cwd?: string, mcpServers: unknown } }} NewSessionRequest
 * @typedef {{ method: "session/load", params: { sessionId: string, mcpServers: unknown } }} LoadSessionRequest
 * @typedef {{ method: "session/set_model", params: { sessionId: string, modelId: string } }} SetModelRequest
 * @typedef {{ method: "session/prompt", params: { sessionId: string, prompt: ContentBlock[] } }} PromptRequest
 * @typedef {{ method: "session/close", params: { sessionId: string } }} CloseSessionRequest
 * @typedef {{ method: null, params: null }} UnknownRequest a method the bridge does not serve
 * @typedef {NoParamsRequest | NewSessionRequest | LoadSessionRequest | SetModelRequest | PromptRequest | CloseSessionRequest | UnknownRequest} AgentRequest
 * @typedef {{ method: "session/cancel", params: { sessionId: string } }} CancelNotification
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const isRecord = (value) => typeof value === "object" && value !== null;

export class RpcError extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} value @returns {ContentBlock[]} */
function contentBlocks(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((block) => isRecord(block) && typeof block.type === "string")) {
    throw new RpcError(-32602, "Invalid params: prompt must be an array of content blocks");
  }
  return value;
}

/**
 * Narrows a request's untrusted params once. Ids become strings, as T3 sends them.
 * @param {string} method @param {unknown} input @returns {AgentRequest}
 */
export function acpRequest(method, input) {
  /** @type {Record<string, unknown>} */
  const params = isRecord(input) ? input : {};
  const sessionId = String(params.sessionId);
  switch (method) {
    case "initialize":
    case "authenticate":
    case "session/set_mode":
      return { method, params: {} };
    case "session/new":
      return { method, params: { cwd: typeof params.cwd === "string" ? params.cwd : undefined, mcpServers: params.mcpServers } };
    case "session/load":
      return { method, params: { sessionId, mcpServers: params.mcpServers } };
    case "session/set_model":
      return { method, params: { sessionId, modelId: String(params.modelId) } };
    case "session/prompt":
      return { method, params: { sessionId, prompt: contentBlocks(params.prompt) } };
    case "session/close":
      return { method, params: { sessionId } };
    default:
      return { method: null, params: null };
  }
}

/** @param {string} method @param {unknown} input @returns {CancelNotification | null} */
export function acpNotification(method, input) {
  if (method !== "session/cancel") return null;
  return { method, params: { sessionId: String(isRecord(input) ? input.sessionId : undefined) } };
}

/**
 * @param {NodeJS.ReadableStream} input @param {NodeJS.WritableStream} output @param {Handlers} handlers
 */
export function connect(input, output, handlers) {
  /** @type {Map<string, { resolve: (value: unknown) => void, reject: (error: Error) => void }>} */
  const pending = new Map();
  let nextId = 1;
  /** @param {JsonRpcMessage} message */
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    /** @type {JsonRpcMessage} */
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write("cloud-agent-acp ignored a line that is not JSON\n");
      return;
    }
    if (message.method === undefined) {
      const waiter = pending.get(String(message.id));
      pending.delete(String(message.id));
      if (message.error) waiter?.reject(new RpcError(message.error.code, message.error.message));
      else waiter?.resolve(message.result);
      return;
    }
    if (message.id === undefined || message.id === null) {
      handlers.onNotification(message.method, message.params ?? {});
      return;
    }
    const id = message.id;
    handlers.onRequest(message.method, message.params ?? {}).then(
      (result) => send({ id, result }),
      (/** @type {Error & { code?: number }} */ error) => {
        process.stderr.write(`cloud-agent-acp ${message.method} failed: ${error.message}\n`);
        send({ id, error: { code: error.code ?? -32603, message: error.message } });
      },
    );
  });

  return {
    closed: new Promise((resolve) => lines.once("close", resolve)),
    /** @param {string} method @param {unknown} params */
    notify: (method, params) => send({ method, params }),
    /** @param {string} method @param {unknown} params @returns {Promise<unknown>} */
    request: (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(String(id), { resolve, reject });
        send({ id, method, params });
      }),
  };
}

/** @typedef {ReturnType<typeof connect>} Connection */
