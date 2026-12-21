import type { JsonObject } from "../types.ts";

export const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export interface PanelReply {
  status: number;
  ok: boolean;
  data?: JsonObject;
  message: string;
  reason: string;
}

/** Accepts `{ code, data, message, reason }` envelopes and bare JSON objects as the reply's data. */
export function sub2ApiReply(parsed: unknown, status: number, httpOk: boolean): PanelReply {
  const body = isObject(parsed) ? parsed : undefined;
  const code = body?.code;
  const rawReason = body?.reason ?? (isObject(body?.error) ? body.error.reason : undefined);
  const reason = typeof rawReason === "string" ? rawReason : typeof rawReason === "number" ? String(rawReason) : "";
  if (!body) return { status, ok: false, message: "", reason };
  const data = isObject(body.data) ? body.data as JsonObject : body;
  const ok = httpOk && (code === undefined || code === 0 || code === "0" || code === "OK");
  const message = typeof body.message === "string" ? body.message : "";
  return ok ? { status, ok: true, data, message, reason } : { status, ok: false, message, reason };
}

/** Token payload: the object carrying `access_token`, unwrapping a `data` envelope when present. */
export function parseTokenBody(parsed: unknown): JsonObject | undefined {
  const body = isObject(parsed) ? parsed : undefined;
  if (!body) return undefined;
  return isObject(body.data) ? body.data : body;
}

/** Derives an access-token expiry (epoch ms) from the refresh response or the token's JWT `exp`. */
export function tokenExpiry(data: JsonObject, token: string): number | undefined {
  if (typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0) {
    const at = Date.now() + data.expires_in * 1000;
    return at <= 8640000000000000 ? at : undefined;
  }
  if (typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt) && data.expiresAt > 0) return data.expiresAt;
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    const exp = isObject(payload) && typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp : 0;
    return exp > 0 ? exp * 1000 : undefined;
  } catch { return undefined; }
}

export function tokenPair(data: JsonObject, currentRefresh: string, rotate: boolean): { accessToken: string; refreshToken: string } | undefined {
  if (!nonEmpty(data.access_token) || data.refresh_token !== undefined && !nonEmpty(data.refresh_token)) return undefined;
  if (rotate && !nonEmpty(data.refresh_token)) return undefined;
  return { accessToken: (data.access_token as string).trim(),
    refreshToken: nonEmpty(data.refresh_token) ? data.refresh_token.trim() : currentRefresh };
}