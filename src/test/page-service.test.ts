import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { presets } from "../lib/checkin/registry.ts";
import { closePageService, createPageServer, ensurePageService } from "../lib/page-service.ts";
import { providerSlot } from "../lib/provider-plugin.ts";
import { TelegramLogins } from "../lib/telegram/login.ts";
import { TelegramSessions } from "../lib/telegram/session.ts";

const binding = { id: "personal", apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
const registry = { apiId: binding.apiId, apiHash: binding.apiHash, accounts: [binding.id] };
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  const closed = once(server, "close");
  server.close();
  await closed;
}
async function pageToken(base: string) {
  const html = await (await fetch(base)).text();
  const token = html.match(/name="page-token" content="([\w-]{43})"/)?.[1];
  assert.ok(token);
  return token;
}
async function fixture(t: TestContext, factory: ConstructorParameters<typeof TelegramLogins>[1] = async () => {
  throw new Error("synthetic private error");
}) {
  const directory = await mkdtemp(join(tmpdir(), "telegram-page-"));
  const sessions = new TelegramSessions(directory);
  const logins = new TelegramLogins(sessions, factory);
  logins.configure(registry);
  const server = createPageServer(logins);
  const base = `http://127.0.0.1:${await listen(server)}/`;
  t.after(async () => {
    await close(server);
    await rm(directory, { force: true, recursive: true });
  });
  const token = await pageToken(base);
  const headers = { Origin: "null", "X-Page-Token": token, "Content-Type": "application/json" };
  const api = (action: string, body: unknown = binding, overrides = {}) => fetch(`${base}api/telegram/${action}`, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  return { base, token, api, headers, sessions, logins };
}

test("editor serves only relative, typed assets under a restricted policy and a listener-specific token", async (t) => {
  const { base, token } = await fixture(t);
  const response = await fetch(base + "index.html");
  const html = await response.text();
  assert.match(response.headers.get("content-type"), /^text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const csp = response.headers.get("content-security-policy");
  for (const directive of ["default-src 'none'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'", ...["connect", "script", "style"].map((key) => `${key}-src 'self' ${new URL(base).origin}`)]) assert.ok(csp.includes(directive));
  assert.ok(html.includes(token));
  assert.ok(!html.includes(binding.apiHash));
  assert.notEqual((await fixture(t)).token, token);
  const paths = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(paths.includes("service-bridge.js") && paths.includes("app.js") && paths.includes("style.css"));
  for (const path of paths) {
    assert.match(path, /^[a-z.-]+\.(css|js)$/);
    const asset = await fetch(base + path, { headers: { Origin: "null" } });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), path.endsWith("css") ? /^text\/css/ : /^text\/javascript/);
    assert.equal(asset.headers.has("access-control-allow-origin"), false);
    assert.ok(!(await asset.text()).includes(token));
  }
  for (const path of ["boot.html", "boot.js", "package.json", "_magpie/bridge.js", "%2findex.html", "api/options"]) assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await fetch(base, { method: "POST" })).status, 405);
  const req = request(base, { headers: { Host: "other.example" } });
  req.end();
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 403);
  res.resume();
});

test("editor initializes from the host catalog without exposing executable preset files", async t => {
  const { base } = await fixture(t);
  const html = await (await fetch(base)).text();
  const sandbox: { AutocompactLogic?: PageLogic } = {};
  for (const [, path] of html.matchAll(/<script src="([^"/]+)" defer>/g)) {
    runInNewContext(await (await fetch(base + path)).text(), sandbox);
    if (sandbox.AutocompactLogic) break;
  }
  const catalog = Array.from(presets.values(), preset => preset.metadata);
  assert.deepEqual(structuredClone([...sandbox.AutocompactLogic.PRESETS.values()]), catalog);
  assert.equal((await fetch(`${base}presets/${catalog[0].id}/index.ts`)).status, 404);
});

test("sandbox preflight only allows the login API, no credentials, exact origin, nonce and saved binding required", async (t) => {
  const { base, api, headers, logins } = await fixture(t);
  const url = base + "api/telegram/status";
  const preflight = (origin: string, names: string) => fetch(url, { method: "OPTIONS", headers: { Origin: origin,
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": names } });
  const response = await preflight("null", "content-type,x-page-token");
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "null");
  assert.equal(response.headers.get("access-control-allow-methods"), "POST");
  assert.equal(response.headers.has("access-control-allow-credentials"), false);
  assert.equal((await preflight("null", "content-type,x-page-token,x-unexpected")).status, 403);
  assert.equal((await preflight("https://other.example", "content-type,x-page-token")).status, 403);
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await api("status?x=1")).status, 400);
  assert.equal((await api("status", null)).status, 400);
  assert.equal((await api("status", { ...binding, password: "not allowed" })).status, 400);
  assert.equal((await api("status", binding, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await api("status", binding, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await api("status", binding, { Origin: "https://other.example" })).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers: { "X-Page-Token": headers["X-Page-Token"] } })).status, 403);
  for (const change of [{ id: "work" }, { apiId: 123 }, { apiHash: "f".repeat(32) }]) {
    for (const action of ["status", "start", "forget"]) {
      const denied = await api(action, { ...binding, ...change });
      assert.equal(denied.status, 403);
      assert.ok(!(await denied.text()).includes(binding.apiHash));
    }
  }
  assert.deepEqual(await (await api("status", binding, { Origin: new URL(base).origin })).json(), { state: "empty" });
  logins.configure(undefined);
  assert.equal((await api("status")).status, 403);
});

test("login requests cap both declared and streamed JSON, and never echo a secret or SDK error", async (t) => {
  const { base, api, headers } = await fixture(t);
  const url = base + "api/telegram/password";
  assert.equal((await api("password", { flowId: "gone", password: "a".repeat(16384) })).status, 413);
  const req = request(url, { method: "POST", headers });
  req.write("a".repeat(8192));
  req.end("b".repeat(8193));
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 413);
  res.resume();
  assert.equal((await fetch(url, { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await api("password", { flowId: "gone", password: "" })).status, 400);
  for (const action of ["poll", "password", "cancel"]) {
    const response = await api(action, { flowId: "gone", ...(action === "password" ? { password: "private-value" } : {}) });
    assert.equal(response.status, 410);
    assert.ok(!(await response.text()).includes("private-value"));
  }
  const start = await api("start");
  assert.equal(start.status, 202);
  const { flowId } = await start.json();
  assert.match(flowId, /^[\w-]{43}$/);
  let result;
  const deadline = AbortSignal.timeout(3000);
  do {
    deadline.throwIfAborted();
    result = await (await api("poll", { flowId })).json();
  } while (result.state === "starting");
  assert.equal(result.state, "failed");
  assert.ok(!JSON.stringify(result).includes("synthetic private error"));
});

test("one active scan per binding and no removal during login", async (t) => {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<never>();
  const { api } = await fixture(t, async () => { started.resolve(); return pending.promise; });
  const starts = await Promise.all([api("start"), api("start")]);
  assert.deepEqual(starts.map((r) => r.status).sort(), [202, 409]);
  await started.promise;
  assert.equal((await api("forget")).status, 409);
  const { flowId } = await starts.find((r) => r.ok).json();
  assert.equal((await api("password", { flowId, password: "not-yet" })).status, 409);
  assert.deepEqual(await (await api("cancel", { flowId })).json(), { state: "cancelled" });
  pending.reject(new Error("cancelled"));
  assert.deepEqual(await (await api("forget")).json(), { state: "empty" });
});

test("slot zero publishes only validated accounts even with no active providers", async (t) => {
  const probe = createServer();
  const pagePort = await listen(probe);
  await close(probe);
  const dir = await mkdtemp(join(tmpdir(), "telegram-slot-"));
  const previous = process.env.XDG_STATE_HOME;
  const bun = globalThis.Bun;
  t.after(async () => {
    globalThis.Bun = bun;
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await closePageService();
    await rm(dir, { recursive: true, force: true });
  });
  globalThis.Bun = {};
  process.env.XDG_STATE_HOME = dir;
  const options = { pagePort, global: { telegramAccounts: registry } };
  const base = `http://127.0.0.1:${pagePort}/`;
  await providerSlot(0, {}, options);
  const token = await pageToken(base);
  const status = () => fetch(base + "api/telegram/status", { method: "POST", body: JSON.stringify(binding),
    headers: { Origin: "null", "Content-Type": "application/json", "X-Page-Token": token } });
  assert.deepEqual(await (await status()).json(), { state: "empty" });
  await providerSlot(1, {}, { pagePort });
  assert.equal((await status()).status, 200);
  await assert.rejects(providerSlot(0, {}, { ...options, providers: { first: { enabled: false, telegramAccounts: registry } } }), /只能配置在 global/);
  assert.equal((await status()).status, 403);
  await providerSlot(0, {}, { ...options, providers: { first: { enabled: false } } });
  assert.equal((await status()).status, 200);
});

test("pagePort uses decimal ports and singleton listeners survive conflicts and configuration reload", async (t) => {
  const { pagePort } = globalThis.AutocompactTelegramConfig;
  for (const invalid of [0, 65536, -1, 1.5, null, undefined, true, "", "3.4", "1e3", "0xff", "80a"]) assert.equal(pagePort(invalid), 37461);
  assert.equal(pagePort(" 00001 "), 1);
  assert.equal(pagePort(65535), 65535);
  const held = createServer();
  const port = await listen(held);
  t.after(closePageService);
  const warnings: string[] = [];
  const warn = t.mock.method(console, "warn", (message: string) => warnings.push(message));
  try { await ensurePageService({ pagePort: port, global: { telegramAccounts: registry } }); }
  finally { warn.mock.restore(); await close(held); }
  assert.deepEqual(warnings, [`配置页端口 ${port}：EADDRINUSE`]);
  const base = `http://127.0.0.1:${port}/`;
  await ensurePageService({ pagePort: port });
  const token = await pageToken(base);
  await Promise.all([ensurePageService({ pagePort: port }), ensurePageService({ pagePort: String(port) })]);
  assert.equal(await pageToken(base), token);
  const other = await listen(held);
  await close(held);
  await ensurePageService({ pagePort: other });
  assert.notEqual(await pageToken(`http://127.0.0.1:${other}/`), token);
  await assert.rejects(fetch(base));
});
