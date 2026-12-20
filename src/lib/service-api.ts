import { DiscoveryError } from "./provider-runtime.ts";
import type { ServiceState } from "./service-config.ts";
import { serviceVersion, staleMessage } from "./service-contract.ts";

function error(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
}

async function forwardWebSocketFrame(
  frameText: string, id: string, keyId: string, search: string, state: ServiceState,
  send: (text: string) => void, signal: AbortSignal,
) {
  const current = state.current;
  let frame: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(frameText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    frame = parsed as Record<string, unknown>;
  } catch {
    send(JSON.stringify({ type: "error", error: { code: "invalid_json", message: "无效的 WebSocket 消息" } }));
    return;
  }
  if (frame.type !== "response.create") {
    send(JSON.stringify({ type: "error", error: { code: "unsupported_message", message: `不支持的 WebSocket 消息类型：${String(frame.type)}` } }));
    return;
  }
  const { type: _type, ...body } = frame;
  const outgoing = new Request(`http://127.0.0.1/internal/providers/${id}/accounts/${keyId}/v1/responses${search}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-service-registration": current.registrationRevision },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  let response: Response;
  try { response = await current.runtime.forward(id, keyId, outgoing); }
  catch { response = Response.json({ error: { code: "provider_failure", message: "供应商请求失败" } }, { status: 502 }); }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail: unknown;
    try { detail = JSON.parse(text)?.error; } catch {}
    send(JSON.stringify({ type: "error", error: detail ?? { code: "provider_failure", message: `上游返回 HTTP ${response.status}` } }));
    return;
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const text = await response.text().catch(() => "");
    let detail: unknown;
    try { detail = JSON.parse(text)?.error ?? { message: text.slice(0, 256) }; } catch { detail = { message: text.slice(0, 256) }; }
    send(JSON.stringify({ type: "error", error: detail }));
    return;
  }
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffer = "";
  const forward = (raw: string) => {
    const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    send(JSON.stringify(parsed));
  };
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const raw of events) forward(raw);
    }
    buffer += decoder.decode();
    if (buffer.trim()) forward(buffer);
  } finally { await reader.cancel().catch(() => {}); }
}

// Responses WebSocket frames are JSON text frames carrying a `type`; each
// `response.create` becomes the same streaming Responses request as HTTP
// (without `type`, `stream: true`). Invalid or unsupported frames return an
// error event and keep the connection listening for the next frame.
export async function handleServiceWebSocket(
  request: Request, state: ServiceState, send: (text: string) => void, close: (code: number) => void, signal: AbortSignal,
): Promise<void> {
  const url = new URL(request.url);
  const current = state.current;
  const fail = (code: string, message: string) => {
    send(JSON.stringify({ type: "error", error: { code, message } }));
    close(1008);
  };
  if (request.headers.get("x-service-registration") !== current.registrationRevision) return fail("stale_configuration", staleMessage);
  const match = /^\/internal\/providers\/([a-z0-9][a-z0-9_-]*)\/accounts\/([a-z0-9_-]+)\/v1\/responses$/.exec(url.pathname);
  if (!match) return fail("not_found", "接口不存在");
  const [, id, keyId] = match;
  const descriptor = current.runtime.slots.find((slot) => slot?.id === id);
  if (!descriptor) return fail("not_found", "供应商不存在");
  if (!descriptor.accounts.some((account) => account.keyId === keyId)) return fail("unknown_account", "账号不存在");
  if (!request.body) return;
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) return;
    buffer += decoder.decode(part.value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      // Frames are handled in arrival order; each response completes before
      // the next inbound frame is dispatched.
      await forwardWebSocketFrame(line, id, keyId, url.search, state, send, signal);
    }
  }
}

export async function handleServiceRequest(request: Request, state: ServiceState): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/internal/health" && request.method === "GET") return Response.json({ service: "advanced-provider", version: serviceVersion }, { headers: { "Cache-Control": "no-store" } });
  if (url.pathname === "/internal/manifest" && request.method === "GET") {
    const { registrationRevision, runtime } = state.current;
    return Response.json({ registrationRevision, slots: runtime.slots }, { headers: { "Cache-Control": "no-store" } });
  }
  const current = state.current;
  if (request.headers.get("x-service-registration") !== current.registrationRevision) return error(409, "stale_configuration", staleMessage);
  const match = /^\/internal\/providers\/([a-z0-9][a-z0-9_-]*)\/(registration|accounts\/([a-z0-9_-]+)\/(models|usage|v1(?:\/.*)?))$/.exec(url.pathname);
  if (!match) return error(404, "not_found", "接口不存在");
  const [, id, route, keyId, action] = match;
  const descriptor = current.runtime.slots.find((slot) => slot?.id === id);
  if (!descriptor) return error(404, "not_found", "供应商不存在");
  const account = descriptor.accounts.find((entry) => entry.keyId === keyId);
  if (keyId && !account) return error(401, "unknown_account", "账号不存在");
  if (!action?.startsWith("v1/") && request.method !== "GET") return error(405, "method_not_allowed", "请求方法不支持");
  if (action === "usage" && !descriptor.usage) return Response.json({ windows: [] }, { headers: { "Cache-Control": "no-store" } });
  try {
    if (route === "registration") {
      try { return Response.json(await current.runtime.registration(id, request.signal), { headers: { "Cache-Control": "no-store" } }); }
      catch (cause) { if (cause instanceof DiscoveryError) return error(502, "discovery_failed", cause.message); throw cause; }
    }
    if (action === "models") return Response.json(await current.runtime.models(id, keyId!, request.signal), { headers: { "Cache-Control": "no-store" } });
    if (action === "usage") return Response.json(await current.runtime.usage(id, keyId!), { headers: { "Cache-Control": "no-store" } });
    const response = await current.runtime.forward(id, keyId!, request);
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (cause) {
    if (cause instanceof DiscoveryError) return error(502, "discovery_failed", cause.message);
    if (cause instanceof Error && cause.message === staleMessage) return error(409, "stale_configuration", staleMessage);
    return error(502, "provider_failure", "供应商请求失败");
  }
}
