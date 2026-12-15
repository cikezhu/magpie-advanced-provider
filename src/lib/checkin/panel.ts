/*
 * Panel session flow adapted from magpie-plugin-xingchi/index.mjs.
 * MIT License
 * Copyright (c) 2026 postdare
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { CheckinContext, CheckinResult, CheckinSession, JsonObject } from "./sdk.ts";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

export async function openPanel(ctx: CheckinContext, session: CheckinSession, panel: URL, actionHeaders?: Record<string, string>) {
  if (!session.refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写网页 refresh token" } satisfies CheckinResult;
  let refreshed = false;
  const request = async (path: string, method: string, body?: { refresh_token: string } | { code: string }) => {
    ctx.signal.throwIfAborted();
    const refreshing = path === "auth/refresh";
    const headers = new Headers({ accept: "application/json", ...(!refreshing && actionHeaders) });
    if (!refreshing) headers.set("authorization", `Bearer ${session.accessToken}`);
    const userAgent = ctx.headers.get("user-agent");
    if (userAgent !== null) headers.set("user-agent", userAgent);
    if (body) headers.set("content-type", "application/json");
    const res = await ctx.fetch(new URL(path, panel), { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    let parsed: JsonObject | undefined;
    try { parsed = await res.json(); } catch { /* Never expose raw upstream bodies. */ }
    const data = object(parsed) && Object.hasOwn(parsed, "data") ? parsed.data : parsed;
    return { status: res.status, ok: res.ok && object(parsed) && (parsed.code === undefined || parsed.code === 0) && object(data),
      data, reason: object(parsed) ? parsed.reason : undefined };
  };
  const refresh = async () => {
    refreshed = true;
    const res = await request("auth/refresh", "POST", { refresh_token: session.refreshToken });
    if (!res.ok || typeof res.data.access_token !== "string" || !res.data.access_token.trim()
      || res.data.refresh_token !== undefined && (typeof res.data.refresh_token !== "string" || !res.data.refresh_token.trim())) return false;
    // save updates the active session only after persisting rotation.
    await session.save!({ accessToken: res.data.access_token.trim(), refreshToken: res.data.refresh_token?.trim() ?? session.refreshToken });
    return true;
  };
  if (!session.accessToken && !await refresh()) return { outcome: "failed", message: "网页会话刷新失败，请更新对应 API key 的 cred 或重新登录站点" } satisfies CheckinResult;
  return async (path: string, method = "GET", body?: { code: string }) => {
    let res = await request(path, method, body);
    // Only retry an explicit unauthenticated rejection, never an ambiguous POST.
    if (res.status === 401 && !refreshed && await refresh()) res = await request(path, method, body);
    return res;
  };
}
