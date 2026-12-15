import { randomUUID } from "node:crypto";
import type { JsonObject, Protocol } from "./types.js";

const types = new Set(["message", "reasoning", "compaction", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "tool_search_call", "tool_search_output"]);
const roles = new Set(["system", "developer", "user", "assistant", "tool", "function"]);
const parts = new Set(["text", "input_text", "output_text", "input_image", "image_url", "image", "input_audio", "input_file", "file", "document", "tool_use", "tool_result", "refusal"]);

export function describeItems(items: JsonObject[]) {
  const entries = items.slice(0, 2000).map((item) => {
    const type = item.type ?? (item.role ? "message" : "unknown");
    const content = item.content;
    const blocks = Array.isArray(content) ? content : [];
    const text = typeof content === "string" ? content : blocks.filter((b) => ["text", "input_text", "output_text"].includes(b?.type)).map((b) => typeof b.text === "string" ? b.text : "").join("");
    return { type: types.has(type) ? type : "other", ...(roles.has(item.role) ? { role: item.role } : {}),
      ...(["analysis", "commentary", "final", "final_answer"].includes(item.phase) ? { phase: item.phase } : {}),
      ...(typeof content === "string" || Array.isArray(content) ? { textChars: text.length, blankText: !text.trim(),
        ...(Array.isArray(content) ? { blocks: blocks.map((b) => parts.has(b?.type) ? b.type : "other") } : {}) } : {}),
      ...(item.role === "assistant" && content == null ? { nullContent: true } : {}),
      ...(Array.isArray(item.tool_calls) ? { toolCalls: item.tool_calls.length } : {}) };
  });
  return { count: items.length, items: entries, ...(items.length > entries.length ? { omitted: items.length - entries.length } : {}) };
}

// Upstream messages and arbitrary error codes can contain credentials or prompts.
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "ERR_HTTP2_STREAM_ERROR", "ERR_HTTP2_SESSION_ERROR", "ConnectionClosed", "ConnectionReset"]);

interface Failure {
  name?: string;
  status?: number;
  code?: string;
  cause?: { code?: string };
}

export function failureDetails(caught: unknown, signal: AbortSignal) {
  const error = caught as Failure | null;
  if (signal.aborted) return { reason: signal.reason?.name === "TimeoutError" ? "request_timeout" : "cancelled" };
  if (error?.name === "TimeoutError") return { reason: "attempt_timeout" };
  if (error && Number.isInteger(error.status)) return { reason: "http_error", status: error.status };
  const code = error?.cause?.code ?? error?.code;
  return { reason: code && NETWORK_CODES.has(code) ? code : "other" };
}

// Only allowlisted codes reach clients and logs: upstream messages and error
// codes can carry credentials or prompts.
export function failureCode(caught: unknown) {
  const error = caught as Failure | null;
  if (error?.name === "TimeoutError") return "TIMEOUT";
  if (error?.name === "AbortError") return "CANCELLED";
  const code = error?.cause?.code ?? error?.code;
  return code && NETWORK_CODES.has(code) ? code : "UPSTREAM_CONNECTION_ERROR";
}

export function createDiagnosticLog(provider: string, protocol: Protocol) {
  const started = performance.now(), requestId = randomUUID();
  // Magpie forwards the Bun host's console output to its own managed log.
  return (event: JsonObject) => {
    console.info("[magpie-advanced-provider] " + JSON.stringify({ time: new Date().toISOString(), requestId, provider, protocol,
      elapsedMs: Math.round(performance.now() - started), ...event }));
  };
}
