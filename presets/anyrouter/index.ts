import { anyRouterHeaders } from "../../src/lib/anyrouter.ts";
import { accountCredential } from "../../src/lib/provider-config.ts";
import { definePreset, type PresetContext, type CheckinResult, type JsonObject } from "../../src/lib/checkin/sdk.ts";

const ORIGIN = "https://anyrouter.top";
const fail = (message: string, outcome: CheckinResult["outcome"] = "failed"): CheckinResult => ({ outcome, message: `AnyRouter：${message}` });

async function run({ credential, http1Only, signal, fetch: fetchRequest }: PresetContext): Promise<CheckinResult> {
  const account = accountCredential(credential);
  if (!account) return fail("请填写用户名和登录口令", "ineligible");
  const verification = fail("站点要求额外验证", "captcha");
  const options = { signal, redirect: "error", cache: "no-store", ...(http1Only === true ? { protocol: "http1.1" } : {}) } as const;
  const headers = await anyRouterHeaders(options).catch(() => fail(signal.aborted ? "请求超时" : "读取站点首页失败"));
  if ("outcome" in headers) return headers;
  const request = async (path: string, method = "GET", body?: JsonObject): Promise<JsonObject | undefined> => {
    signal.throwIfAborted();
    const outgoing = new Headers(headers);
    if (body) outgoing.set("content-type", "application/json");
    const response = await fetchRequest(new URL(path, ORIGIN), {
      ...options, method, headers: outgoing, body: JSON.stringify(body),
    });
    const html = response.headers.get("content-type")?.toLowerCase().includes("text/html");
    if (!response.ok || html) {
      void response.body?.cancel().catch(() => {});
      if (html) throw verification;
      return;
    }
    const result = await response.json();
    if (result?.success === true) return result.data;
  };

  try {
    const site = await request("/api/status");
    if (!site) return fail("读取站点配置失败");
    if (site.turnstile_check === true) return verification;
    if (site.turnstile_check !== false || site.password_login_enabled !== true || site.password_login_encryption_enabled !== false)
      return fail("站点当前不支持账号自动登录", "ineligible");
    if (site.checkin_enabled !== true) return fail("站点未开放签到", "inactive");
    const unit = site.quota_per_unit;
    if (!Number.isFinite(unit) || unit < 1) return fail("额度换算比例无效");

    const login = await request("/api/user/login", "POST", { username: account.username, password: account.secret });
    if (!login) return fail("账号登录失败");
    const token = typeof login.access_token === "string" && login.access_token.trim();
    const id = login.user?.id;
    if (!Number.isSafeInteger(id) || id <= 0 || !token)
      return fail("登录未完成，请检查账号验证要求", "ineligible");
    headers.set("authorization", `Bearer ${token}`);
    headers.set("new-api-user", String(id));

    const state = await request("/api/user/checkin");
    if (state?.enabled === false) return fail("站点未开放签到", "inactive");
    const checked = state?.stats?.checked_in_today;
    if (state?.enabled !== true || typeof checked !== "boolean") return fail("未能确认今日签到状态");
    if (checked) return { outcome: "done", message: "AnyRouter：今日已签到" };
    const reward = await request("/api/user/checkin", "POST");
    const quota = reward?.quota_awarded;
    if (!Number.isFinite(quota) || quota < 0) return fail("未能确认签到奖励");
    return { outcome: "claimed", message: "AnyRouter：签到成功", credit: quota / unit };
  } catch (error) {
    if (error === verification) return verification;
    return fail(signal.aborted ? "请求超时" : "站点请求失败，未能确认结果");
  } finally {
    if (headers.has("authorization")) await request("/api/user/auth/logout", "POST").catch(() => {});
  }
}

export default definePreset({ run });
