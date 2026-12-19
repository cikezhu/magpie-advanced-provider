import assert from "node:assert/strict";
import test from "node:test";
import plugin, { Provider02 } from "./runtime-fixture.ts";
import { providerUsage } from "../lib/provider-balance.ts";
import { providerSettings } from "../lib/provider-config.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";

const client = { client: { auth: { set: async () => {} } } };
const code = { type: "code", source: 'return { outcome: "done" };' };

function options() {
  return { providers: { partial: {
    baseURL: "https://partial.example/v1",
    models: { test: {} },
    checkin: code,
    key: [
      { key: "with-credentials", cred: "checkin-credential", balance_key: "balance-credential" },
      { key: "without-credentials" },
    ],
  } } };
}

test("accounts without cred or balance_key fall back to the API key for balance", async (t) => {
  const requests: [string, string | null][] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url: URL | string, init: RequestInit & { headers?: Headers }) => {
    const path = new URL(url).pathname;
    requests.push([path, init.headers.get("authorization")]);
    return Response.json(path.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  };
  t.after(() => { globalThis.fetch = original; });
  const first = await plugin(client, options());
  assert.deepEqual(await Provider02(client, options()), {});
  assert.ok(!Object.hasOwn(first.auth, "checkin"));
  assert.equal(typeof first.auth.usage, "function");
  const bare = async () => ({ type: "api", key: "advanced-provider:partial:key-2" });
  assert.deepEqual(await prepareRuntime(options()).checkin("partial", "key-2"), { outcome: "ineligible", message: "此账号未配置签到凭据" });
  const bareUsage = await first.auth.usage(bare);
  assert.deepEqual(bareUsage.windows, [{ name: "余额", balance: 9, aside: true }]);
  assert.deepEqual(bareUsage.results, [{ id: "key-1", balance: 9 }]);
  assert.deepEqual(requests, [
    ["/v1/dashboard/billing/subscription", "Bearer without-credentials"],
    ["/v1/dashboard/billing/usage", "Bearer without-credentials"],
  ]);
  requests.length = 0;
  const withCredentials = async () => ({ type: "api", key: "advanced-provider:partial:key-1" });
  const boundUsage = await first.auth.usage(withCredentials);
  assert.deepEqual(boundUsage.windows, [{ name: "余额", balance: 9, aside: true }]);
  assert.deepEqual(boundUsage.results, [{ id: "key-1", balance: 9 }]);
  assert.deepEqual(requests, [
    ["/v1/dashboard/billing/subscription", "Bearer balance-credential"],
    ["/v1/dashboard/billing/usage", "Bearer balance-credential"],
  ]);
});

test("a preset with an unconfigured account credential is valid but inactive", async () => {
  const config = { id: "partial", baseURL: "https://partial.example/v1", key: "model-key",
    models: { test: {} }, checkin: { type: "preset", preset: "xingchi" } };
  assert.doesNotThrow(() => providerSettings(config, config.id));
  const hooks = await plugin(client, { providers: { partial: config } });
  assert.ok(!Object.hasOwn(hooks.auth, "checkin"));
  assert.equal((await prepareRuntime({ providers: { partial: config } }).checkin("partial", "key-1")).outcome, "ineligible");
});

test("NewAPI without balance_key stays idle and never sends the API key to site APIs", async (t) => {
  let requests = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { requests++; throw new Error("NewAPI must not use model keys"); };
  t.after(() => { globalThis.fetch = original; });
  const config = { id: "partial", baseURL: "https://partial.example/v1", key: "model-key", models: { test: {} }, balance: "newapi" };
  const hooks = await plugin(client, { providers: { partial: config } });
  assert.deepEqual(await hooks.auth.usage(), { windows: [] });
  assert.deepEqual(await providerUsage(config), { windows: [] });
  assert.equal(requests, 0);
});
