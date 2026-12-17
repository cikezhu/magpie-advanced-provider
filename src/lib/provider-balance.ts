import { accountHeaders, balanceStyle, providerBaseURLs, providerBalanceCredentials, type ProviderConfig } from "./provider-config.ts";
import { anyRouterHeaders } from "./anyrouter.ts";
import type { JsonObject } from "./types.ts";

export interface ProviderUsage {
  windows: { name: string; balance: number; aside: true }[];
  error?: string;
}

const TIMEOUT_MS = 8000;
const KEY_CONCURRENCY = 4;

class NewapiUserIdError extends Error {}
class UpstreamBalanceError extends Error {}

function bodyError(body: unknown) {
  const value = body && typeof body === "object" ? body as JsonObject : undefined;
  const error = value?.error;
  return typeof value?.message === "string" ? value.message
    : typeof error === "string" ? error
      : error && typeof error === "object" && typeof error.message === "string" ? error.message
        : typeof value?.detail === "string" ? value.detail : undefined;
}

async function upstreamFailure(response: Response) {
  let body: unknown;
  try { body = await response.json(); } catch {}
  return bodyError(body)?.trim() || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
}

function amount(value: unknown, allowNegative = false) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const number = Number(value);
  if (Number.isFinite(number) && (allowNegative || number >= 0)) return number;
}

async function newapiBalance(base: string, headers: Headers, options: RequestInit) {
  const response = await fetch(new URL("api/user/self", base), { ...options, headers, redirect: "error" });
  const body: JsonObject = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 401) throw new UpstreamBalanceError(bodyError(body)?.trim() || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);
  const userId = headers.get("new-api-user");
  const mismatchedUser = response.ok && userId && body?.data?.id !== undefined && String(body.data.id) !== userId;
  const rejectedUser = response.status === 401 && [
    "无权进行此操作，未提供 New-Api-User",
    "无权进行此操作，New-Api-User 格式错误",
    "无权进行此操作，New-Api-User 与登录用户不匹配",
  ].includes(body?.message);
  if (mismatchedUser || rejectedUser) {
    throw new NewapiUserIdError("余额暂不可用：请在 API key 的 balance_key JSON 字符串中的 user_id 配置与系统访问令牌所属账号一致的数字用户 ID");
  }
  if (!response.ok) throw new UpstreamBalanceError(bodyError(body)?.trim() || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);
  if (!body || body.error || body.success === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "NewAPI user/self 接口未返回有效额度数据");
  const quota = amount(body.data?.quota, true);
  if (quota !== undefined) return quota / 500000;
}

async function sub2apiBalance(base: string, headers: Headers, options: RequestInit) {
  const response = await fetch(new URL("usage", base), { ...options, headers, redirect: "error" });
  if (!response.ok) throw new UpstreamBalanceError(await upstreamFailure(response));
  const body: JsonObject = await response.json();
  if (!body || body.error || body.success === false || body.isValid === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "上游返回无效余额数据");
  const balance = amount(body.remaining, true);
  // Sub2API subscriptions use -1 for unlimited, not a monetary balance.
  if (body.subscription && balance !== undefined && balance < 0) return;
  return balance;
}

// Legacy OpenAI-compatible billing APIs report usage in hundredths of the
// subscription limit's unit. Proxies may use currency or tokens despite the USD
// field name, so do not invent a unit. Query the whole history: many compatible
// gateways expose a lifetime quota and ignore the date parameters.
async function billingBalance(base: string, headers: Headers, options: RequestInit) {
  const subscriptionURL = new URL("dashboard/billing/subscription", base);
  const usageURL = new URL("dashboard/billing/usage", base);
  usageURL.searchParams.set("start_date", "1970-01-01");
  usageURL.searchParams.set("end_date", new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const read = async (url: URL): Promise<JsonObject> => {
    const response = await fetch(url, { ...options, headers, redirect: "error" });
    if (!response.ok) throw new UpstreamBalanceError(await upstreamFailure(response));
    return response.json();
  };
  // Settle both requests before releasing this worker's slot, even if one fails
  // early. Otherwise a slow sibling could accumulate across keys and roots.
  const [subscriptionResult, usageResult] = await Promise.allSettled([read(subscriptionURL), read(usageURL)]);
  if (subscriptionResult.status === "rejected") throw subscriptionResult.reason;
  if (usageResult.status === "rejected") throw usageResult.reason;
  const subscription = subscriptionResult.value, usage = usageResult.value;
  if (!subscription || !usage || subscription.error || usage.error || subscription.success === false || usage.success === false) {
    throw new UpstreamBalanceError(bodyError(subscription)?.trim() || bodyError(usage)?.trim() || "上游返回无效 billing 数据");
  }
  const limit = amount(subscription.hard_limit_usd), used = amount(usage.total_usage);
  if (limit === undefined || used === undefined) throw new UpstreamBalanceError(bodyError(subscription)?.trim() || bodyError(usage)?.trim() || "上游返回无效 billing 数据");
  const balance = limit - used / 100;
  if (Number.isFinite(balance)) return balance;
}

// Deliberately independent from the inference fallback queue. Query every
// normalized key, without rotating inference credentials or backup base URLs.
export async function providerUsage(config: ProviderConfig & { id: string }): Promise<ProviderUsage> {
  const style = balanceStyle(config);
  if (style === "none") return { windows: [] };
  const keys = providerBalanceCredentials(config, config.id);
  if (!keys.length) return { windows: [] };
  const base = new URL(providerBaseURLs(config)[0]);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const newapi = style === "newapi" || style === "anyrouter";
  const options = { signal,
    ...(style === "anyrouter" ? { cache: "no-store" as const } : {}),
    ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  // NewAPI's site API sits beside v1; preserve reverse-proxy path prefixes.
  // Only OpenAI billing probes another root. Never follow auth redirects.
  if (newapi) base.pathname = base.pathname.replace(/\/v1\/$/, "/");
  const roots = style === "openai" ? [...new Set([base.href, new URL("/", base).href])] : [base.href];
  const readBalance = newapi ? newapiBalance : style === "sub2api" ? sub2apiBalance : billingBalance;
  const balances: number[] = [];
  let next = 0, balanceError: string | undefined;
  const worker = async () => {
    while (next < keys.length && !signal.aborted) {
      const { key, user_id } = keys[next++];
      try {
        const headers = style === "anyrouter" ? await anyRouterHeaders(options)
          : newapi ? new Headers(config.headers) : accountHeaders(config.headers ?? {}, key, "chat");
        if ("outcome" in headers) {
          balanceError = headers.message;
          continue;
        }
        if (newapi) {
          headers.delete("x-api-key"); headers.delete("api-key"); headers.delete("new-api-user");
          headers.set("authorization", key);
          if (user_id !== undefined) headers.set("new-api-user", user_id);
          if (!headers.has("accept")) headers.set("accept", "application/json");
        }
        let rootError: unknown;
        for (const root of roots) {
          if (signal.aborted) break;
          try {
            const balance = await readBalance(root, headers, options);
            if (balance !== undefined && !signal.aborted) {
              balances.push(balance);
              break;
            }
          } catch (error) { rootError = error; }
        }
        if (rootError) throw rootError;
      } catch (error) {
        if (error instanceof NewapiUserIdError) balanceError = error.message;
        else if (error instanceof UpstreamBalanceError) {
          balanceError = error.message.split(key).join("[redacted]") || "余额查询失败";
        }
      }
    }
  };
  // One shared deadline covers running keys, queued keys and root fallback.
  await Promise.all(Array.from({ length: Math.min(KEY_CONCURRENCY, keys.length) }, worker));
  const balance = balances.reduce((sum, value) => sum + value, 0);
  if (!balances.length || !Number.isFinite(balance)) {
    const reason = newapi ? `${style === "anyrouter" ? "AnyRouter" : "NewAPI"} user/self 接口未返回有效额度或查询失败`
      : style === "sub2api" ? "Sub2API usage 接口未返回有限余额或查询失败" : "上游未提供兼容的 billing 接口或查询失败";
    return { error: balanceError ?? `余额暂不可用：${reason}`, windows: [] };
  }
  const partial = balances.length < keys.length;
  return { windows: [{ name: partial ? "余额（部分）" : "余额", balance, aside: true }],
    ...(partial ? { error: `余额查询部分成功（${balances.length}/${keys.length}）` } : {}),
  };
}
