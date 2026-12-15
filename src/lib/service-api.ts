import { BODY_LIMIT, readText } from "./session-http.ts";
import { HTTPError } from "./session-request.ts";
import { DiscoveryError } from "./provider-runtime.ts";
import type { ServiceState } from "./service-config.ts";
import { staleMessage } from "./service-contract.ts";

function error(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
}

async function jsonBody(request: Request) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > BODY_LIMIT) throw new RangeError("large");
  const text = await readText(request.body, BODY_LIMIT);
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SyntaxError();
  return value as Record<string, unknown>;
}

export async function handleServiceRequest(request: Request, state: ServiceState): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/internal/health" && request.method === "GET") return Response.json({ service: "advanced-provider", version: 1 }, { headers: { "Cache-Control": "no-store" } });
  if (url.pathname === "/internal/manifest" && request.method === "GET") {
    const { revision, runtime } = state.current;
    return Response.json({ revision, slots: runtime.slots }, { headers: { "Cache-Control": "no-store" } });
  }
  const current = state.current;
  if (request.headers.get("x-service-revision") !== current.revision) return error(409, "stale_configuration", staleMessage);
  const match = /^\/internal\/providers\/([a-z0-9][a-z0-9_-]*)\/(registration|accounts\/([a-z0-9_-]+)\/(models|usage|checkin|v1(?:\/.*)?))$/.exec(url.pathname);
  if (!match) return error(404, "not_found", "接口不存在");
  const [, id, route, keyId, action] = match;
  const descriptor = current.runtime.slots.find((slot) => slot?.id === id);
  if (!descriptor) return error(404, "not_found", "供应商不存在");
  const account = descriptor.accounts.find((entry) => entry.keyId === keyId);
  if (keyId && !account) return error(401, "unknown_account", "账号不存在");
  if (!action?.startsWith("v1/") && request.method !== (action === "checkin" ? "POST" : "GET")) return error(405, "method_not_allowed", "请求方法不支持");
  if (action === "usage" && !descriptor.usage || action === "checkin" && !descriptor.checkin) return error(404, "not_found", "功能未启用");
  try {
    if (route === "registration") {
      try { return Response.json(await current.runtime.registration(id, request.signal), { headers: { "Cache-Control": "no-store" } }); }
      catch (cause) { if (cause instanceof DiscoveryError) return error(502, "discovery_failed", cause.message); throw cause; }
    }
    if (action === "models") return Response.json(await current.runtime.models(id, keyId!, request.signal), { headers: { "Cache-Control": "no-store" } });
    if (action === "usage") return Response.json(await current.runtime.usage(id, keyId!), { headers: { "Cache-Control": "no-store" } });
    if (action === "checkin") {
      let body: Record<string, unknown>;
      try { body = await jsonBody(request); }
      catch (cause) {
        return cause instanceof RangeError || cause instanceof HTTPError && cause.status === 413 ? error(413, "too_large", "请求过大") : error(400, "invalid_json", "请求无效");
      }
      if (Object.keys(body).some((key) => key !== "provider")) return error(400, "invalid_json", "请求无效");
      return Response.json(await current.runtime.checkin(id, keyId!, body.provider), { headers: { "Cache-Control": "no-store" } });
    }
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
