import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import type { UpstreamInit } from "../lib/upstream-fallback.ts";

const futureJwt = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.signature";
const base = { id: "jarvis-checkin", baseURL: "https://jarvisai.to/v1", key: "sk-inference", cred: "refresh-seed",
  models: { test: {} }, headers: { cookie: "inference-cookie", "x-api-key": "inference-key" },
  checkin: { type: "preset", preset: "jarvis" } as const };
const json = (payload: unknown, status = 200) => Response.json(payload, { status });

type RecordedRequest = { request: Request; init: UpstreamInit; path: string; method: string; body: string };
type Responder = (request: Request, init: UpstreamInit, path: string, method: string, body: string) => Promise<Response> | Response;

async function setup(t: TestContext, respond: Responder, config: Partial<typeof base> = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-jarvis-checkin-"));
  const original = globalThis.fetch, requests: RecordedRequest[] = [];
  globalThis.fetch = async (request: Request, init: UpstreamInit) => {
    const body = await request.clone().text();
    const entry = { request, init, path: new URL(request.url).pathname, method: request.method, body };
    requests.push(entry);
    return respond(request, init, entry.path, entry.method, body);
  };
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
  return { requests, stateDir, run: createProviderCheckin({ ...base, ...config, stateDir }) };
}

function assertAuth(request: Request, expected: string) {
  assert.equal(request.headers.get("authorization"), `Bearer ${expected}`);
  assert.equal(request.headers.get("cookie"), null);
  assert.equal(request.headers.get("x-api-key"), null);
}

test("Jarvis refreshes the web credential, persists rotation, and claims once", async (t) => {
  let done = false, refreshes = 0;
  const { requests, stateDir, run } = await setup(t, async (request, _init, path, method, body) => {
    assert.equal(new URL(request.url).origin, "https://jarvisai.to");
    if (path === "/api/v1/auth/refresh") {
      refreshes++;
      assert.equal(method, "POST");
      assert.equal(request.headers.get("authorization"), null);
      assert.deepEqual(JSON.parse(body), { refresh_token: refreshes === 1 ? "refresh-seed" : "refresh-2" });
      return json({ access_token: futureJwt, refresh_token: `refresh-${refreshes + 1}`, expires_in: 3600 });
    }
    assertAuth(request, futureJwt);
    if (path === "/perks/api/status") return json({ user: { banned: false }, checkin: { done, streak: done ? 8 : 7 } });
    if (path === "/perks/api/checkin") {
      assert.equal(method, "POST");
      done = true;
      return json({ amount: 1.5, streak: 8 });
    }
    assert.fail(`unexpected request ${path}`);
  });
  assert.deepEqual(await run(), { outcome: "claimed", credit: 1.5, message: "签到成功，+$1.50（连签 8 天）" });
  assert.deepEqual(await run(), { outcome: "done", message: "今天已签到（连签 8 天）" });
  assert.equal(refreshes, 1, "a saved unexpired access token skips another refresh");
  assert.equal(requests.filter(({ method }) => method === "POST").length, 2, "refresh and one checkin only");
  assert.equal(requests.filter(({ path }) => path === "/perks/api/checkin").length, 1);
  const files = (await readdir(join(stateDir, "checkin"))).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(await readFile(join(stateDir, "checkin", files[0]), "utf8")).value.refreshToken, "refresh-2");
});

test("Jarvis falls back to the Sub2API checkin extension when perks status is 404", async (t) => {
  let checked = false;
  const { run } = await setup(t, async (_request, _init, path, method) => {
    if (path === "/api/v1/auth/refresh") return json({ access_token: futureJwt, refresh_token: "refresh-2", expires_in: 3600 });
    if (path === "/perks/api/status") return json({ message: "not found" }, 404);
    if (path === "/api/checkin/status") return json({ data: { checked, enabled: true } });
    if (path === "/api/checkin" && method === "POST") {
      checked = true;
      return json({ data: { amount: 2.25, streak: 3 } });
    }
    assert.fail(`unexpected request ${path}`);
  });
  assert.deepEqual(await run(), { outcome: "claimed", credit: 2.25, message: "签到成功，+$2.25（连签 3 天）" });
  assert.deepEqual(await run(), { outcome: "done", message: "今天已签到" });
});

test("Jarvis reports inactive, banned, and auth failures without submitting checkin", async (t) => {
  let mode = "unsupported", refreshes = 0;
  const { requests, run } = await setup(t, async (_request, _init, path) => {
    if (path === "/api/v1/auth/refresh") {
      refreshes++;
      return json({ access_token: futureJwt, refresh_token: `refresh-${refreshes + 1}`, expires_in: 3600 });
    }
    if (path === "/perks/api/status") {
      if (mode === "unsupported") return json({ message: "not found" }, 404);
      if (mode === "banned") return json({ user: { banned: true }, checkin: { done: false } });
      return json({}, 401);
    }
    if (path === "/api/checkin/status") return json({ message: "not found" }, 404);
    assert.fail(`unexpected request ${path}`);
  });
  assert.deepEqual(await run(), { outcome: "inactive", message: "该站没有开启每日签到" });
  mode = "banned";
  assert.deepEqual(await run(), { outcome: "ineligible", message: "账号已停用，无法签到" });
  mode = "auth";
  assert.deepEqual(await run(), { outcome: "failed", message: "Jarvis 登录已过期或令牌无效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" });
  assert.equal(requests.filter(({ method, path }) => method === "POST" && /checkin/.test(path)).length, 0);
});

test("Jarvis validates the host and required refresh token before requesting", async (t) => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return json({}, 401); };
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-jarvis-checkin-"));
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });

  assert.deepEqual(await createProviderCheckin({ ...base, cred: "", stateDir })(),
    { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 Jarvis 网页 refresh token" });
  assert.deepEqual(await createProviderCheckin({ ...base, baseURL: "https://other.example/v1", stateDir })(),
    { outcome: "failed", message: "Jarvis 预设仅支持 https://jarvisai.to 作为首个 Base URL" });
  assert.equal(calls, 0);
});

test("Jarvis reports a rejected refresh token without checking in", async (t) => {
  const { requests, run } = await setup(t, async (_request, _init, path, method, body) => {
    assert.equal(path, "/api/v1/auth/refresh");
    assert.equal(method, "POST");
    assert.deepEqual(JSON.parse(body), { refresh_token: "refresh-seed" });
    return json({ code: 401, message: "invalid refresh token", reason: "REFRESH_TOKEN_INVALID" }, 401);
  });
  assert.deepEqual(await run(),
    { outcome: "failed", message: "Jarvis 面板令牌刷新失败：refresh_token 已失效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" });
  assert.equal(requests.length, 1);
});
