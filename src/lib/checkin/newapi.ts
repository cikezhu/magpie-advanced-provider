import type { CheckinContext } from "./types.ts";
import type { JsonObject } from "../types.ts";
import { isObject } from "./panel-common.ts";

export interface NewApiLoginOptions {
  username: string;
  password: string;
  /** Extra headers on every request (e.g. the preset's fixed user agent or cookie). */
  headers?: Record<string, string>;
  /** Reuses an already-fetched and validated site status payload instead of probing again. */
  status?: JsonObject;
}

export interface NewApiLoginSuccess {
  ok: true;
  /** Site root resolved from the first base URL. */
  origin: URL;
  /** Parsed `data` from the site status probe. */
  status: JsonObject;
  /** Login payload (`data` of the login response); may omit access_token/user ID on extension logins. */
  payload: JsonObject;
  /** Bearer token, empty when the site's login response carries none. */
  token: string;
  userId: number;
}

export interface NewApiLoginFailure {
  ok: false;
  /** Parsed `data` from the site status probe, when it succeeded. */
  status?: JsonObject;
  captcha?: boolean;
  /** True when the configured base URL cannot host a site login. */
  invalidOrigin?: boolean;
  failure: string;
}

export type NewApiLoginResult = NewApiLoginSuccess | NewApiLoginFailure;

/**
 * NewAPI-style password login: site status probe, Turnstile gate, password
 * login and extraction of the bearer token and numeric user ID. Requests go
 * to the first base URL's origin only, never follow redirects, never send
 * the inference key, and use `api/status` + `api/user/login?turnstile=`.
 * A successful login whose payload has no token/user ID is still returned as
 * success (`token` empty, `userId` 0); callers decide whether that is enough.
 */
export async function newApiLogin(ctx: CheckinContext, options: NewApiLoginOptions): Promise<NewApiLoginResult> {
  let origin: URL;
  try {
    origin = new URL(ctx.baseURL);
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash) throw new Error();
    origin.pathname = origin.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    if (origin.pathname && origin.pathname !== "/") throw new Error();
    origin.pathname = "/";
  } catch {
    return { ok: false, invalidOrigin: true, failure: "账号登录要求 HTTPS 站点根地址或 /v1 API 地址" };
  }
  const request = async (path: string, init: RequestInit = {}) => {
    ctx.signal.throwIfAborted();
    const headers = new Headers({ accept: "application/json", ...options.headers });
    if (init.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    return ctx.fetch(new URL(path, origin), { ...init, redirect: "error", headers });
  };
  const readJson = async (response: Response): Promise<JsonObject | undefined> => {
    if (!response.ok) return undefined;
    try { const body = await response.json() as unknown; return isObject(body) ? body : undefined; }
    catch { return undefined; }
  };
  const site = options.status ?? await (async () => {
    const probe = await readJson(await request("api/status"));
    return probe?.success === true && isObject(probe.data) ? probe.data : undefined;
  })();
  if (!site) return { ok: false, failure: "读取站点配置失败" };
  if (site.turnstile_check === true)
    return { ok: false, status: site, captcha: true, failure: "站点启用了 Turnstile；账号凭据自动登录不支持验证码" };
  const login = await readJson(await request("api/user/login?turnstile=", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: options.username, password: options.password }),
  }));
  if (login?.success !== true || !isObject(login.data))
    return { ok: false, status: site, failure: "账号登录失败；凭据无效、账号受限或站点拒绝登录" };
  const token = typeof login.data.access_token === "string" ? login.data.access_token.trim() : "";
  const id = isObject(login.data.user) ? login.data.user.id : undefined;
  const userId = Number.isSafeInteger(id) && (id as number) > 0 ? (id as number) : 0;
  return { ok: true, origin, status: site, token, userId, payload: login.data };
}

/** Standard NewAPI authenticated headers: bearer token plus numeric user ID. */
export function newApiHeaders(token: string, userId: number): Record<string, string> {
  return { authorization: `Bearer ${token}`, "new-api-user": String(userId) };
}

/** NewAPI account credential JSON: `{ username, secret }`. */
export function parseNewApiAccount(value: string): { username: string; secret: string } | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  if (!isObject(parsed) || typeof parsed.username !== "string" || !parsed.username.trim()
    || typeof parsed.secret !== "string" || !parsed.secret) return undefined;
  return { username: parsed.username.trim(), secret: parsed.secret };
}