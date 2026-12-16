import { definePanelPreset, type CheckinResult, type JsonObject } from "../../src/lib/checkin/sdk.ts";

const ORIGIN = "https://jarvisai.to";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const num = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const n = Number(value); return Number.isFinite(n) ? n : null; }
  return null;
};
const unwrap = (value: unknown) => object(value) && "data" in value ? value.data : value;
const errText = (payload: unknown) => {
  if (object(payload)) {
    const code = text(payload.code);
    const message = text(payload.message) || text(payload.error);
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    if (code) return code;
  }
  return "";
};

function parseTokenInput(raw: unknown) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return {};
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as JsonObject;
      return {
        accessToken: text(parsed.auth_token) || text(parsed.accessToken) || text(parsed.token),
        refreshToken: text(parsed.refresh_token) || text(parsed.refreshToken),
      };
    } catch { /* Fall through to the raw bearer token path. */ }
  }
  return { accessToken: value.replace(/^Bearer\s+/i, "").trim(), refreshToken: "" };
}

function tokenPayload(token: string): JsonObject | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return object(payload) ? payload : undefined;
  } catch { return undefined; }
}

function isExpired(token: string) {
  const exp = num(tokenPayload(token)?.exp);
  return exp === null || Date.now() >= exp * 1000 - 60_000;
}

const authFailure = /expired|过期|失效|401|unauthorized|invalid token|invalid refresh|请先登录|未登录|重新登录|refresh_token_invalid/i;

// The panel login endpoint is protected by Cloudflare Turnstile, so only the browser
// access token (auth_token) can be supplied. Sub2API rotates the refresh token on every
// refresh, so the rotated pair is persisted before later requests use it.
export default definePanelPreset(async (ctx, session) => {
  const configured = new URL(ctx.baseURL);
  if (configured.protocol !== "https:" || configured.hostname !== "jarvisai.to")
    return { outcome: "failed", message: "Jarvis 预设仅支持 https://jarvisai.to 作为首个 Base URL" };
  const initial = parseTokenInput(ctx.credential);
  const seededRefresh = session.refreshToken ? parseTokenInput(session.refreshToken) : {};
  let accessToken = session.accessToken || initial.accessToken;
  let refreshToken = seededRefresh.refreshToken || seededRefresh.accessToken || initial.refreshToken;
  if (!accessToken && !refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 Jarvis 面板网页令牌（localStorage 的 auth_token）" };

  const request = async (path: string, options: { method?: string; body?: JsonObject; token?: string } = {}) => {
    ctx.signal.throwIfAborted();
    const headers = new Headers({ accept: "application/json" });
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    const response = await ctx.fetch(new URL(path, ORIGIN), {
      method: options.method ?? "GET", redirect: "error", headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    let payload: unknown;
    try { payload = await response.json(); } catch { /* Never expose upstream bodies. */ }
    return { status: response.status, ok: response.ok, payload: object(payload) ? payload : undefined };
  };

  const saveTokens = async (nextAccess: string, nextRefresh: string) => {
    const payload = tokenPayload(nextAccess);
    const exp = num(payload?.exp);
    await session.save?.({ accessToken: nextAccess, refreshToken: nextRefresh,
      ...(exp !== null && exp > 0 ? { accessExpiresAt: exp * 1000 } : {}) });
    accessToken = nextAccess;
    refreshToken = nextRefresh;
  };

  const refresh = async () => {
    if (!refreshToken) return false;
    const response = await request("/api/v1/auth/refresh", { method: "POST", body: { refresh_token: refreshToken } });
    const data = unwrap(response.payload);
    const nextAccess = text(object(data) ? data.access_token : undefined);
    if (!response.ok || !nextAccess) return false;
    const nextRefresh = text(object(data) ? data.refresh_token : undefined) || refreshToken;
    await saveTokens(nextAccess, nextRefresh);
    return true;
  };

  if (!accessToken || isExpired(accessToken)) {
    if (!await refresh())
      return { outcome: "failed", message: "Jarvis 面板令牌刷新失败：refresh_token 已失效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };
  }

  const checkinStatus = async () => {
    let perks = await request("/perks/api/status", { token: accessToken });
    if (perks.status === 401 && refreshToken && await refresh()) perks = await request("/perks/api/status", { token: accessToken });
    if (perks.ok) {
      const data = unwrap(perks.payload);
      return { kind: "perks" as const, data: object(data) ? data : undefined };
    }
    if (perks.status !== 404) return { error: errText(perks.payload) || `HTTP ${perks.status}`, status: perks.status };
    let ext = await request("/api/checkin/status", { token: accessToken });
    if (ext.status === 401 && refreshToken && await refresh()) ext = await request("/api/checkin/status", { token: accessToken });
    if (ext.status === 404) return { unsupported: true as const };
    if (!ext.ok) return { error: errText(ext.payload) || `HTTP ${ext.status}`, status: ext.status };
    const data = unwrap(ext.payload);
    return { kind: "ext" as const, data: object(data) ? data : undefined };
  };

  const status = await checkinStatus();
  if ("unsupported" in status) return { outcome: "inactive", message: "该站没有开启每日签到" };
  if ("error" in status && status.error) {
    if (status.status === 401 || authFailure.test(status.error))
      return { outcome: "failed", message: "Jarvis 登录已过期或令牌无效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };
    return { outcome: "failed", message: `读取 Jarvis 签到状态失败：${status.error}` };
  }
  const perks = status.kind === "perks";
  const data = status.data ?? {};
  const state = perks && object(data.checkin) ? data.checkin : data;
  if (perks && object(data.user) && data.user.banned === true) return { outcome: "ineligible", message: "账号已停用，无法签到" };
  const done = perks ? state.done === true : data.checked === true || data.checked_in === true;
  if (done) {
    const streak = num(state.streak) ?? num(data.streak);
    return { outcome: "done", message: streak !== null ? `今天已签到（连签 ${streak} 天）` : "今天已签到" };
  }
  if (!perks && data.enabled === false) return { outcome: "inactive", message: text(data.notice) || "该站签到未开启" };

  const claim = await request(perks ? "/perks/api/checkin" : "/api/checkin", { method: "POST", token: accessToken });
  if (claim.status === 404) return { outcome: "inactive", message: "该站没有开启每日签到" };
  if (!claim.ok) {
    const error = errText(claim.payload) || `HTTP ${claim.status}`;
    if (/已签|already/i.test(error)) return { outcome: "done", message: "今天已签到" };
    if (claim.status === 401 || authFailure.test(error))
      return { outcome: "failed", message: "Jarvis 登录已过期，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };
    return { outcome: "failed", message: `Jarvis 签到失败：${error}` };
  }
  const body = unwrap(claim.payload);
  const amount = num(object(body) ? body.amount : undefined);
  const streak = num(object(body) ? body.streak : undefined);
  return {
    outcome: "claimed",
    ...(amount !== null && amount >= 0 ? { credit: amount } : {}),
    message: `签到成功${amount !== null && amount >= 0 ? `，+$${amount.toFixed(2)}` : ""}${streak !== null && streak > 0 ? `（连签 ${streak} 天）` : ""}`,
  } satisfies CheckinResult;
});
