import { DiscoveryError } from "./provider-runtime.ts";
import type { ServiceState } from "./service-config.ts";
import { serviceVersion, staleMessage } from "./service-contract.ts";

function error(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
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
