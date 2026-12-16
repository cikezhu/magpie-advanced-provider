import { definePanelPreset, panelResponse, type CheckinResult, type JsonObject, type PanelResponse } from "../../src/lib/checkin/sdk.ts";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const num = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const n = Number(value); return Number.isFinite(n) ? n : null; }
  return null;
};
const truthyFlag = (value: unknown) => value === true || value === 1;
const DAILY_MIN_AVAILABLE = 0.01;
const SESSION_HINT = "官网会话无效或已过期，请重新登录 openminds.one 后更新对应 API key 的 cred";

const tokenExpiry = (data: JsonObject, token: string) => {
  const seconds = num(data.expires_in);
  const at = num(data.expiresAt);
  if (seconds !== null && seconds > 0) return Date.now() + seconds * 1000;
  if (at !== null && at > 0) return at;
  try {
    const exp = num(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).exp);
    return exp !== null && exp > 0 ? exp * 1000 : null;
  } catch { return null; }
};

function failure(response: PanelResponse, stage: string): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: `${stage}失败：${SESSION_HINT}` };
  return { outcome: "failed", message: `${stage}失败，请稍后重试` };
}

// Refresh token is supplied by the current API key's cred binding. The paired rotated tokens
// are stored in the private check-in session before any request uses them. The console origin
// is fixed to openminds.one so website tickets never reach a different host.
export default definePanelPreset(async (ctx, session) => {
  const configured = new URL(ctx.baseURL);
  if (configured.protocol !== "https:" || !["openminds.one", "www.openminds.one"].includes(configured.hostname))
    return { outcome: "failed", message: "OpenMinds 预设仅支持 https://openminds.one 作为首个 Base URL" };
  const refreshToken = session.refreshToken;
  let accessToken = session.accessToken;
  let expiresAt = session.accessExpiresAt ?? NaN;
  const panel = new URL("https://openminds.one/");

  const request = async (path: string, method = "GET", body?: { refresh_token: string } | Record<string, never>) => {
    ctx.signal.throwIfAborted();
    const authenticated = body?.refresh_token === undefined;
    const headers = new Headers({ accept: "application/json" });
    if (authenticated && accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await ctx.fetch(new URL(path, panel), { method, redirect: "error", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let parsed: JsonObject | undefined;
    try { parsed = await response.json(); } catch { /* Do not expose upstream response bodies. */ }
    const data = object(parsed?.data) ? parsed.data : undefined;
    const codeOk = object(parsed) ? parsed.code === undefined || parsed.code === 0 : false;
    return panelResponse(response.status, response.ok && codeOk && data !== undefined, data,
      typeof parsed?.message === "string" ? parsed.message : "", typeof parsed?.reason === "string" ? parsed.reason : "");
  };

  const refresh = async () => {
    const response = await request("api/v1/auth/refresh", "POST", { refresh_token: refreshToken });
    if (!response.ok || !text(response.data.access_token)
      || response.data.refresh_token !== undefined && !text(response.data.refresh_token)) return false;
    const token = text(response.data.access_token);
    const nextExpiry = tokenExpiry(response.data, token);
    const tokens = { accessToken: token, refreshToken: text(response.data.refresh_token) || refreshToken,
      ...(nextExpiry !== null && nextExpiry <= 8640000000000000 ? { accessExpiresAt: nextExpiry } : {}) };
    await session.save!(tokens);
    accessToken = tokens.accessToken;
    expiresAt = tokens.accessExpiresAt ?? NaN;
    return true;
  };

  if (!refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 OpenMinds 官网 refresh token" };
  if (!accessToken || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 30000) {
    if (!await refresh()) return { outcome: "failed", message: "OpenMinds 官网 refresh token 换取 access token 失败，请检查 refresh token" };
  }

  const initial = await request("claim/api/status");
  const state = initial.ok ? initial.data : undefined;
  if (!state) {
    if (initial.ok) return { outcome: "failed", message: "OpenMinds 每日补满状态返回异常" };
    return failure(initial, "读取每日补满状态");
  }
  if (state.enabled === false) return { outcome: "inactive", message: "OpenMinds 每日补满已关闭" };
  if (state.enabled !== undefined && !truthyFlag(state.enabled))
    return { outcome: "failed", message: "OpenMinds 每日补满状态返回异常" };
  if (truthyFlag(state.claimed_today)) {
    const credit = num(state.claimed_amount);
    return { outcome: "done", message: "今日已完成补满", ...(credit !== null && credit >= 0 ? { credit } : {}) };
  }
  const available = num(state.available);
  if (available === null) return { outcome: "failed", message: "OpenMinds 可补金额返回异常" };
  if (available < DAILY_MIN_AVAILABLE) return { outcome: "done", message: "今日暂无可补额度" };

  // A timed-out or non-200 POST is ambiguous: the site may have committed it. Never resend;
  // re-read status read-only (a 401 after POST is not proof of non-execution either).
  let claim: PanelResponse;
  try {
    claim = await request("claim/api/daily", "POST", {});
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { outcome: "failed", message: "OpenMinds 每日补满结果不明，请查看官网状态后再决定是否重试" };
  }
  if (claim.ok) {
    const credit = num(claim.data.amount);
    return { outcome: "claimed", message: "OpenMinds 每日补满成功", ...(credit !== null && credit >= 0 ? { credit } : {}) };
  }
  try {
    const after = await request("claim/api/status");
    if (after.ok && truthyFlag(after.data.claimed_today)) {
      const credit = num(after.data.claimed_amount);
      return { outcome: "claimed", message: "OpenMinds 每日补满成功", ...(credit !== null && credit >= 0 ? { credit } : {}) };
    }
  } catch (error) {
    if (ctx.signal.aborted) throw error;
  }
  return { outcome: "failed", message: "OpenMinds 每日补满未确认成功，请查看官网状态后再决定是否重试" };
});
