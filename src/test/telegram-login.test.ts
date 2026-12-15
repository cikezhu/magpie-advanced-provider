import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import QRCode from "qrcode";
import type { TelegramClient } from "teleproto";
import type { ApiCredentials, QrCodeAuthParams } from "teleproto/client/auth";
import { createClient, type TelegramBinding } from "../lib/telegram/client.ts";
import { LoginError, TelegramLogins } from "../lib/telegram/login.ts";
import { TelegramSessions } from "../lib/telegram/session.ts";

const proxyVariables = ["ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
const proxies = proxyVariables.map(name => [name, process.env[name]] as const);
for (const name of proxyVariables) delete process.env[name];
after(() => { for (const [name, value] of proxies) if (value === undefined) delete process.env[name]; else process.env[name] = value; });

const app = { apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
const personal = { ...app, id: "personal" }, work = { ...app, id: "work" };
const registry = { ...app, accounts: [personal.id, work.id] };
const old = { session: "private-old-session", userId: "101" };
const user = { className: "User", id: 9007199254740993n, bot: false, phone: "private-phone" };
const saved = { session: "private-new-session", userId: user.id.toString() };
const now = 1_800_000_000;

function controlled(connect?: () => Promise<void>, session = saved.session) {
  const connecting = Promise.withResolvers<void>(), destroyed = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<QrCodeAuthParams>(), result = Promise.withResolvers<unknown>();
  const calls = { created: [] as [TelegramBinding, string][], signIn: [] as ApiCredentials[], connected: 0, destroyed: 0 };
  const factory: typeof createClient = async (binding, initial) => {
    calls.created.push([binding, initial]);
    return {
      async connect() { calls.connected++; connecting.resolve(); await connect?.(); },
      async signInUserWithQrCode(credentials: ApiCredentials, params: QrCodeAuthParams) {
        calls.signIn.push(credentials);
        ready.resolve(params);
        return result.promise;
      },
      session: { save: () => session },
      async destroy() { calls.destroyed++; destroyed.resolve(); },
    } as unknown as TelegramClient;
  };
  return { factory, calls, ready: ready.promise, connecting: connecting.promise, result, destroyed: destroyed.promise };
}

async function fixture(t: TestContext, factory: typeof createClient) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-telegram-"));
  const sessions = new TelegramSessions(directory);
  const runs = t.mock.method(sessions, "run");
  // Join the actual SQLite transactions, including cancellation and teardown.
  const settled = async () => { await Promise.allSettled(runs.mock.calls.map((call) => call.result)); };
  const logins = new TelegramLogins(sessions, factory);
  logins.configure(registry);
  t.after(async () => {
    logins.close();
    await settled();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, sessions, logins, settled };
}

test("real SDK construction is silent and leaves the empty client disconnected", async (t) => {
  const logs: unknown[] = [];
  for (const level of ["log", "debug", "warn", "info", "error"] as const)
    t.mock.method(console, level, (...args: unknown[]) => { logs.push(args); });
  const client = await createClient(personal, "");
  try {
    assert.equal(client.disconnected, true);
    assert.equal(client.session.save(), "");
    assert.equal(client.logger.logLevel, "none");
  } finally { await client.destroy(); }
  assert.deepEqual(logs, []);
});

test("login uses the service proxy and never exposes invalid proxy credentials", async t => {
  const previous = process.env.ALL_PROXY;
  const proxy = createServer();
  t.after(() => {
    if (previous === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = previous;
    proxy.close();
  });
  const requests: unknown[] = [];
  proxy.on("connect", (req, socket) => {
    requests.push([req.url, req.headers["proxy-authorization"]]);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const { logins, settled } = await fixture(t, async (binding, initial) => {
    const client = await createClient(binding, initial);
    client.session.setDC(2, "127.0.0.1", 443);
    return client;
  });
  process.env.ALL_PROXY = `http://a%40b:private%3Apass@127.0.0.1:${address.port}`;
  const first = logins.start(personal);
  await settled();
  assert.deepEqual(requests, [["127.0.0.1:443", `Basic ${Buffer.from("a@b:private:pass").toString("base64")}`]]);
  assert.equal(logins.poll(first.flowId).state, "failed");

  process.env.ALL_PROXY = "http://user:private@invalid:port";
  const second = logins.start(personal);
  await settled();
  assert.deepEqual(logins.poll(second.flowId), { state: "failed", error: "请检查服务的代理设置" });
});

test("QR refresh, expiration, one-use password and successful replacement reveal only public progress", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const sdk = controlled();
  const { directory, sessions, logins, settled } = await fixture(t, sdk.factory);
  const before = JSON.stringify(registry);
  assert.deepEqual(await logins.status(personal), { state: "empty" });
  assert.deepEqual(sdk.calls.created, []);
  await sessions.save(personal, old);
  const start = logins.start(personal), id = start.flowId;
  assert.deepEqual(start, { state: "starting", flowId: id });
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.throws(() => logins.start(personal), { status: 409 });
  await assert.rejects(logins.forget(personal), { status: 409 });
  assert.throws(() => logins.password(id, "private-password"), { status: 409 });
  const auth = await sdk.ready;
  assert.deepEqual(sdk.calls.created, [[personal, ""]]);
  assert.deepEqual(sdk.calls.signIn, [app]);
  assert.deepEqual(await logins.status(personal), { state: "saved" });
  logins.configure({ ...app, accounts: [work.id, personal.id] });
  assert.equal(auth.abortSignal.aborted, false);

  await auth.qrCode({ token: Buffer.from("private-token"), expires: now + 2 });
  const first = logins.poll(id);
  if (first.state !== "qr") assert.fail("missing QR image");
  assert.match(first.image, /^data:image\/png;base64,iVBORw0KGgo/);
  assert.doesNotMatch(JSON.stringify(first), /private-|tg:\/\/|cHJpdmF0ZS10b2tlbg/);
  await Promise.all([
    auth.qrCode({ token: Buffer.from("stale"), expires: now + 30 }),
    auth.qrCode({ token: Buffer.from([251, 255]), expires: now + 4 }),
  ]);
  t.mock.timers.tick(2000);
  assert.deepEqual(logins.poll(id), { state: "qr", expires: now + 4, image: await QRCode.toDataURL("tg://login?token=-_8") });
  t.mock.timers.tick(2000);
  assert.deepEqual(logins.poll(id), { state: "starting" });
  await auth.qrCode({ token: Buffer.from("expired"), expires: now + 4 });
  assert.deepEqual(logins.poll(id), { state: "starting" });

  const rendering = auth.qrCode({ token: Buffer.from("late-token"), expires: now + 30 });
  const password = auth.password("private-password-hint");
  await rendering;
  assert.deepEqual(logins.poll(id), { state: "password" });
  assert.throws(() => logins.password(id, ""), { status: 400 });
  assert.deepEqual(logins.password(id, " private-password "), { state: "verifying" });
  assert.throws(() => logins.password(id, "again"), { status: 409 });
  assert.equal(await password, " private-password ");
  assert.deepEqual(logins.poll(id), { state: "verifying" });
  sdk.result.resolve(user);
  await settled();
  assert.deepEqual(logins.poll(id), { state: "saved" });
  assert.deepEqual(logins.cancel(id), { state: "saved" });
  assert.equal(sdk.calls.destroyed, 1);
  assert.equal(JSON.stringify(registry), before);
  assert.deepEqual(await new TelegramSessions(directory).read(personal), saved);
  const [record] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  const path = join(directory, record), content = await readFile(path, "utf8");
  assert.deepEqual(JSON.parse(content).value, saved);
  assert.doesNotMatch(content, /private-(?:password|token|phone|old)|0123456789abcdef|personal/);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  t.mock.timers.tick(29_999);
  assert.deepEqual(logins.poll(id), { state: "saved" });
  t.mock.timers.tick(1);
  assert.throws(() => logins.poll(id), { status: 410 });
});

test("status and deletion are bound to saved app and account, including reads crossing reconfiguration", async (t) => {
  const sdk = controlled();
  const { directory, sessions, logins } = await fixture(t, sdk.factory);
  await sessions.save(personal, saved);
  for (const other of [work, { ...personal, apiId: app.apiId + 1 }, { ...personal, apiHash: "a".repeat(32) }])
    assert.equal(await sessions.read(other), null);
  for (const other of [{ ...personal, id: "missing" }, { ...personal, apiId: 1 }, { ...personal, apiHash: "private-wrong-hash" }]) {
    await assert.rejects(logins.status(other), { status: 403 });
    await assert.rejects(logins.forget(other), { status: 403 });
    assert.throws(() => logins.start(other), (error) => error instanceof LoginError && error.status === 403 && !error.message.includes("private-"));
  }
  const pending = logins.status(personal);
  logins.configure();
  await assert.rejects(logins.status(personal), { status: 403 });
  logins.configure(registry);
  await assert.rejects(pending, { status: 403 });
  assert.deepEqual(await logins.status(personal), { state: "saved" });
  const [record] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  const path = join(directory, record), envelope = JSON.parse(await readFile(path, "utf8"));
  for (const value of [{ ...saved, session: " " }, { ...saved, userId: "-1" }, { ...saved, password: "private-password" }, null]) {
    await writeFile(path, value ? JSON.stringify({ ...envelope, value }) : "{private-malformed");
    await assert.rejects(sessions.read(personal));
    assert.deepEqual(await logins.status(personal), { state: "invalid" });
  }
  await sessions.save(work, old);
  assert.deepEqual(await logins.forget(personal), { state: "empty" });
  assert.deepEqual(await logins.forget(personal), { state: "empty" });
  assert.deepEqual(await logins.status(personal), { state: "empty" });
  assert.deepEqual(await sessions.read(work), old);
  assert.deepEqual(sdk.calls.created, []);
});

test("SDK, password, identity and serialization failures do not log secrets or damage a prior login", async (t) => {
  const logs: string[] = [];
  for (const method of ["log", "debug", "info", "warn", "error"] as const)
    t.mock.method(console, method, (...args: unknown[]) => { logs.push(args.join(" ")); });
  const error = new Error("private-credential");
  const attempts = [
    { sdk: controlled(async () => { throw error; }), connectFailed: true },
    { sdk: controlled(), password: true },
    { sdk: controlled(), result: { ...user, bot: true } },
    { sdk: controlled(), result: { ...user, className: "UserEmpty" } },
    { sdk: controlled(undefined, ""), result: user },
    { sdk: controlled(), result: { ...user, id: -5n } },
  ];
  let factory: typeof createClient;
  const { sessions, logins, settled } = await fixture(t, (binding, value) => factory(binding, value));
  await sessions.save(personal, old);
  for (const { sdk, password, result, connectFailed } of attempts) {
    factory = sdk.factory;
    const { flowId } = logins.start(personal);
    if (password) {
      const auth = await sdk.ready;
      const wait = auth.password("private-hint");
      logins.password(flowId, "private-credential");
      await wait;
      assert.equal(await auth.onError(error), true);
      sdk.result.reject(error);
    } else if (!connectFailed) {
      await sdk.ready;
      sdk.result.resolve(result);
    }
    await settled();
    const failure = logins.poll(flowId);
    if (failure.state !== "failed") assert.fail("failed login reported success");
    assert.match(failure.error, /重新扫码/);
    assert.doesNotMatch(JSON.stringify(failure), /private-|0123456789abcdef/);
    assert.equal(sdk.calls.destroyed, 1);
    assert.deepEqual(await sessions.read(personal), old);
  }
  assert.doesNotMatch(logs.join("\n"), /private-|0123456789abcdef/);
});

test("cancelling or replacing a binding prevents late success; unrelated accounts can log in concurrently", async (t) => {
  const a = controlled(), b = controlled(), retry = controlled();
  const attempts = [a, retry];
  const { sessions, logins, settled } = await fixture(t, (binding, value) =>
    (binding.id === work.id ? b : attempts.shift()).factory(binding, value));
  await sessions.save(personal, old);
  const first = logins.start(personal), second = logins.start(work);
  assert.notEqual(first.flowId, second.flowId);
  const [auth] = await Promise.all([a.ready, b.ready]);
  const prompt = auth.password("private-hint");
  assert.deepEqual(logins.cancel(first.flowId), { state: "cancelled" });
  assert.deepEqual(logins.cancel(first.flowId), { state: "cancelled" });
  await assert.rejects(prompt);
  assert.equal(auth.abortSignal.aborted, true);
  a.result.resolve(user);
  b.result.resolve(user);
  await settled();
  assert.deepEqual(logins.poll(second.flowId), { state: "saved" });
  assert.deepEqual(await sessions.read(personal), old);
  assert.deepEqual(await sessions.read(work), saved);
  const next = logins.start(personal);
  const pending = await retry.ready;
  retry.result.resolve(user);
  logins.configure({ ...registry, apiHash: "b".repeat(32) });
  logins.configure(registry);
  await settled();
  assert.equal(pending.abortSignal.aborted, true);
  assert.deepEqual(logins.poll(next.flowId), { state: "cancelled" });
  assert.deepEqual(await sessions.read(personal), old);
  assert.deepEqual([a, b, retry].map((attempt) => attempt.calls.destroyed), [1, 1, 1]);
});

test("timeouts cover a hanging connection and outstanding password; close rejects waits and drops flows", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const connecting = Promise.withResolvers<void>();
  const first = controlled(() => connecting.promise), second = controlled(), closing = controlled();
  const attempts = [first, second, closing];
  const { sessions, logins, settled } = await fixture(t, (binding, value) => attempts.shift().factory(binding, value));
  const a = logins.start(personal);
  await first.connecting;
  t.mock.timers.tick(180_000);
  await settled();
  assert.deepEqual(logins.poll(a.flowId), { state: "expired" });
  assert.equal(first.calls.destroyed, 1);
  connecting.resolve();
  const b = logins.start(personal);
  const auth = await second.ready;
  const prompt = auth.password();
  t.mock.timers.tick(179_999);
  assert.deepEqual(logins.poll(b.flowId), { state: "password" });
  t.mock.timers.tick(1);
  await assert.rejects(prompt);
  await settled();
  assert.deepEqual(logins.poll(b.flowId), { state: "expired" });
  assert.equal(auth.abortSignal.aborted, true);
  assert.equal(second.calls.destroyed, 1);
  assert.deepEqual(first.calls.signIn, []);
  const c = logins.start(personal);
  const waiting = (await closing.ready).password();
  logins.close();
  await assert.rejects(waiting);
  await settled();
  assert.throws(() => logins.poll(b.flowId), { status: 410 });
  assert.throws(() => logins.cancel(c.flowId), { status: 410 });
  assert.throws(() => logins.start(personal), { status: 403 });
  assert.equal(closing.calls.destroyed, 1);
  assert.equal(await sessions.read(personal), null);
});

test("a late client factory is discarded without connecting or holding the account lock", async (t) => {
  const sdk = controlled(), began = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { logins, settled } = await fixture(t, async (binding, value) => {
    began.resolve();
    await release.promise;
    return sdk.factory(binding, value);
  });
  const { flowId } = logins.start(personal);
  await began.promise;
  logins.cancel(flowId);
  await settled();
  assert.deepEqual(await logins.forget(personal), { state: "empty" });
  release.resolve();
  await sdk.destroyed;
  assert.equal(sdk.calls.connected, 0);
  assert.equal(sdk.calls.destroyed, 1);
});

test("pending lock operations respect login and deletion deadlines and binding revocation", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const sdk = controlled();
  const { directory, sessions, logins, settled } = await fixture(t, sdk.factory);
  await sessions.save(personal, old);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const owner = new TelegramSessions(directory).run(personal, new AbortController().signal, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    const { flowId } = logins.start(personal);
    t.mock.timers.tick(180_000);
    await settled();
    assert.deepEqual(logins.poll(flowId), { state: "expired" });
    const busy = logins.forget(personal);
    assert.throws(() => logins.start(personal), { status: 409 });
    t.mock.timers.tick(5000);
    await assert.rejects(busy, { status: 409 });
    const revoked = logins.forget(personal);
    logins.configure({ ...app, accounts: [work.id] });
    logins.configure(registry);
    await assert.rejects(revoked, { status: 403 });
  } finally { release.resolve(); await owner; }
  assert.deepEqual(sdk.calls.created, []);
  assert.deepEqual(await sessions.read(personal), old);
  assert.deepEqual(await logins.forget(personal), { state: "empty" });
  assert.equal(await sessions.read(personal), null);
});

test("once committing, cancellation conflicts and saved is reported only after the atomic write", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const sdk = controlled();
  const { sessions, logins, settled } = await fixture(t, sdk.factory);
  await sessions.save(personal, old);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const save = sessions.save.bind(sessions);
  t.mock.method(sessions, "save", async (binding, value) => {
    entered.resolve();
    await release.promise;
    await save(binding, value);
  });
  const { flowId } = logins.start(personal);
  await sdk.ready;
  sdk.result.resolve(user);
  await entered.promise;
  try {
    assert.throws(() => logins.cancel(flowId), { status: 409 });
    t.mock.timers.tick(180_000);
    assert.deepEqual(logins.poll(flowId), { state: "verifying" });
    assert.deepEqual(await sessions.read(personal), old);
    logins.configure();
    await assert.rejects(logins.status(personal), { status: 403 });
    logins.configure(registry);
    assert.throws(() => logins.start(personal), { status: 409 });
    await assert.rejects(logins.forget(personal), { status: 409 });
  } finally { release.resolve(); }
  await settled();
  assert.deepEqual(logins.poll(flowId), { state: "saved" });
  assert.deepEqual(await sessions.read(personal), saved);
});
