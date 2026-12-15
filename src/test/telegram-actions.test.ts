import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Api, type TelegramClient } from "teleproto";
import type { TelegramActions } from "../lib/checkin/types.js";
import { withTelegram } from "../lib/telegram/actions.js";
import { TelegramSessions } from "../lib/telegram/session.js";

const binding = { id: "personal", apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
const saved = { session: "synthetic-session", userId: "987654321" };
const peer = "@test_bot";
const message = (id: number, out = false, rawText?: string, buttons?: object[][]) =>
  ({ id, out, rawText, getButtons: async () => buttons, client: "private-client", media: "private-media" });

async function fixture(t: TestContext, methods = {}, save = true) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-actions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = new TelegramSessions(directory);
  if (save) await sessions.save(binding, saved);
  const controller = new AbortController(), secrets: string[] = [];
  const connect = t.mock.fn(async () => true), getMe = t.mock.fn(async () => ({ id: BigInt(saved.userId) }));
  const destroy = t.mock.fn(async () => {});
  const client = { connect, getMe, destroy, ...methods } as unknown as TelegramClient;
  const factory = t.mock.fn(async () => client);
  const run = <T>(fn: (actions: TelegramActions) => Promise<T>) => withTelegram(binding, controller.signal, secrets, fn, sessions, factory);
  return { sessions, run, controller, client, connect, getMe, destroy, secrets, factory };
}

test("parallel first calls share one client, send literal text and expose only message copies and callback labels", async t => {
  const sends: unknown[] = [], reads: unknown[] = [];
  const buttons = [[{ text: "website", url: "https://example.test" }], [{ text: "签到", data: Buffer.from("private-data") }, { text: "share" }]];
  const text = "  **hello** https://example.test  ";
  const f = await fixture(t, {
    async sendMessage(...args: unknown[]) { sends.push(args); return message(8, true, text); },
    async getMessages(...args: unknown[]) { reads.push(args); return [message(7, false, undefined, buttons), message(6, true, "past")]; },
  });
  let closed: TelegramActions;
  const [sent, recent] = await f.run(async actions => {
    closed = actions;
    assert.ok(Object.isFrozen(actions));
    assert.deepEqual(Object.keys(actions).sort(), ["clickButton", "getMessages", "sendMessage", "waitForReply"]);
    return Promise.all([actions.sendMessage(peer, text), actions.getMessages(peer), actions.getMessages(peer, 100)]);
  });
  assert.deepEqual(sends, [[peer, { message: text, formattingEntities: [], linkPreview: false }]]);
  assert.deepEqual(reads, [[peer, { limit: 10 }], [peer, { limit: 100 }]]);
  assert.deepEqual(sent, { id: 8, text, out: true, buttons: [] });
  assert.deepEqual(recent, [{ id: 7, out: false, text: "", buttons: [["签到"]] }, { id: 6, out: true, text: "past", buttons: [] }]);
  recent[0].buttons[0][0] = "changed";
  assert.equal(buttons[1][0].text, "签到");
  assert.deepEqual(f.secrets, [binding.apiHash, saved.session]);
  assert.equal(f.factory.mock.callCount(), 1);
  assert.equal(f.connect.mock.callCount(), 1);
  assert.equal(f.getMe.mock.callCount(), 1);
  assert.equal(f.destroy.mock.callCount(), 1);
  await assert.rejects(closed.sendMessage(peer, text), /已结束/);
  assert.equal(sends.length, 1);
});

test("pinned bot sends and waits on the same verified entity, rejecting a recycled username or non-bot", async t => {
  const peer = { username: "@keyruobot", botId: "9043183295" };
  const bot = { id: BigInt(peer.botId), bot: true };
  const entities = [{ id: 123n, bot: true }, { ...bot, bot: false }, bot];
  const targets: unknown[] = [];
  const f = await fixture(t, {
    async getEntity(name: string) { assert.equal(name, peer.username); return entities.shift(); },
    async sendMessage(target: unknown) { targets.push(target); return message(5, true); },
    async getMessages(target: unknown) { targets.push(target); return [message(6, false, "reply")]; },
  });
  await f.run(async actions => {
    await assert.rejects(actions.sendMessage(peer, "/checkin"), /身份不匹配/);
    await assert.rejects(actions.sendMessage(peer, "/checkin"), /身份不匹配/);
    const sent = await actions.sendMessage(peer, "/checkin");
    assert.equal((await actions.waitForReply(peer, sent.id)).text, "reply");
  });
  assert.deepEqual(targets, [bot, bot]);
});

test("invalid peers, text, IDs and limits fail before a session read", async t => {
  const f = await fixture(t);
  const read = t.mock.method(f.sessions, "read");
  await f.run(async a => {
    for (const peer of [null, "", " \t"]) await assert.rejects(a.getMessages(peer), /参数/);
    for (const text of [null, "", "  "]) {
      await assert.rejects(a.sendMessage(peer, text), /参数/);
      await assert.rejects(a.clickButton(peer, 1, text), /参数/);
    }
    for (const id of [0, -1, NaN, 1.5, 2 ** 53]) {
      await assert.rejects(a.waitForReply(peer, id), /参数/);
      await assert.rejects(a.clickButton(peer, id, "OK"), /参数/);
    }
    for (const limit of [0, -1, 101, 1.5, NaN, null]) await assert.rejects(a.getMessages(peer, limit), /参数/);
  });
  assert.equal(read.mock.callCount(), 0);
  assert.equal(f.factory.mock.callCount(), 0);
});

test("reply search includes an immediate response and follows full outgoing pages to the earliest new incoming message", async t => {
  const queries: unknown[] = [];
  const f = await fixture(t, {
    async getMessages(chat: string, options: { minId: number }) {
      queries.push([chat, options]);
      if (options.minId === 10) return Array.from({ length: 100 }, (_, i) => message(i + 11, true));
      return [message(110), message(111, true), message(112, false, "first"), message(113, false, "second")];
    },
  });
  await f.run(async a => {
    for (const after of [111, 10]) assert.deepEqual(await a.waitForReply(peer, after), { id: 112, text: "first", out: false, buttons: [] });
  });
  assert.deepEqual(queries, [111, 10, 110].map(minId => [peer, { minId, reverse: true, limit: 100 }]));
});

test("clicks require a unique exact callback in a fresh lookup of that peer, with no password or URL handling", async t => {
  const clicked: unknown[] = [], requests: unknown[] = [];
  const callback = (text: string, reply: unknown, requiresPassword = false) => ({ text, data: Buffer.from("private"), button: { type: { requiresPassword } },
    async click(options: unknown) { clicked.push(options); return reply; } });
  const good = callback("OK", new Api.messages.BotCallbackAnswer({ message: "done", cacheTime: 0, url: "https://example.test" }));
  const other = ["url", "keyboard", "phone", "location"].map(text => ({ text, click() { clicked.push(text); } }));
  const messages = new Map([
    [1, message(1, false, "", [[good, ...other]])],
    [2, message(2, false, "", [[good], [good]])],
    [3, message(3, false, "", [[callback("OK", null, true)]])],
    [4, message(4, false, "", [[callback("OK", null)]])],
    [5, message(5, false, "", [[callback("OK", "https://example.test")]])],
    [6, message(6, false, "", [[callback("OK", { message: "not a callback" })]])],
    [7, message(7, false, "", [[callback("OK", new Api.messages.BotCallbackAnswer({ cacheTime: 0 }))]])],
  ]);
  const f = await fixture(t, { async getMessages(chat: string, params: { ids: number }) {
    requests.push([chat, params]);
    return [chat === peer ? messages.get(params.ids) : undefined];
  } });
  await f.run(async a => {
    assert.equal(await a.clickButton(peer, 1, "OK"), "done");
    assert.equal(await a.clickButton(peer, 7, "OK"), "");
    await assert.rejects(a.clickButton("@elsewhere", 1, "OK"), /按钮/);
    for (const label of [" OK", "ok", ...other.map(o => o.text)]) await assert.rejects(a.clickButton(peer, 1, label), /按钮/);
    for (const id of [2, 3, 8]) await assert.rejects(a.clickButton(peer, id, "OK"), /按钮/);
    assert.deepEqual(clicked, [{}, {}]);
    for (const id of [4, 5, 6]) await assert.rejects(a.clickButton(peer, id, "OK"), /按钮/);
  });
  assert.deepEqual(requests.slice(0, 3), [[peer, { ids: 1 }], [peer, { ids: 7 }], ["@elsewhere", { ids: 1 }]]);
  assert.deepEqual(clicked, [{}, {}, {}, {}, {}]);
});

test("missing, corrupt, revoked, bot or mismatched sessions require re-login without replacing prior state", async t => {
  const missing = await fixture(t, {}, false);
  const fetch = (a: TelegramActions) => a.getMessages(peer);
  const relogin = { message: "请在 Telegram Accounts 重新扫码登录" };
  await assert.rejects(missing.run(fetch), relogin);
  t.mock.method(missing.sessions, "read", async () => { throw new Error("private-corrupt-record"); });
  await assert.rejects(missing.run(fetch), relogin);
  assert.equal(missing.factory.mock.callCount(), 0);
  for (const getMe of [async () => ({ id: 111n }), async () => ({ id: BigInt(saved.userId), bot: true }),
    async () => { throw Object.assign(new Error("private-revoked"), { code: 401 }); }]) {
    const f = await fixture(t, { getMe });
    await assert.rejects(f.run(fetch), relogin);
    assert.equal(f.destroy.mock.callCount(), 1);
    assert.deepEqual(await f.sessions.read(binding), saved);
  }
});

test("connection and operation errors never forward SDK details and sends are never replayed", async t => {
  const fail = t.mock.fn(async () => { throw new Error("private-detail"); });
  const offline = await fixture(t, { connect: fail });
  await assert.rejects(offline.run(a => a.getMessages(peer)), { message: "Telegram 连接失败" });
  assert.equal(offline.destroy.mock.callCount(), 1);
  const connected = await fixture(t, { sendMessage: fail });
  await assert.rejects(connected.run(a => a.sendMessage(peer, "test")), { message: "Telegram 操作失败" });
  assert.equal(fail.mock.callCount(), 2);
  assert.equal(connected.destroy.mock.callCount(), 1);
});

test("aborting a pending lookup blocks a late click, destroys the client and releases the lock", async t => {
  const started = Promise.withResolvers<void>(), lookup = Promise.withResolvers<unknown[]>();
  const click = t.mock.fn();
  const f = await fixture(t, { async getMessages() { started.resolve(); return lookup.promise; } });
  let pending: Promise<string>;
  const run = f.run(async a => pending = a.clickButton(peer, 1, "OK"));
  await started.promise;
  f.controller.abort();
  await assert.rejects(run, /已结束/);
  await f.sessions.run(binding, AbortSignal.timeout(1000), async () => assert.equal(f.destroy.mock.callCount(), 1));
  lookup.resolve([message(1, false, "", [[{ data: Buffer.from("data"), text: "OK", button: { type: {} }, click }]])]);
  await assert.rejects(pending, /已结束/);
  assert.equal(click.mock.callCount(), 0);
});

test("returning from a script cancels an unfinished reply wait and invalidates the old actions", async t => {
  const started = Promise.withResolvers<void>();
  const getMessages = t.mock.fn(async () => { started.resolve(); return []; });
  const f = await fixture(t, { getMessages });
  let waiting: Promise<void>;
  await f.run(async actions => {
    waiting = assert.rejects(actions.waitForReply(peer, 5), /已结束/);
    await started.promise;
    await setImmediate();
  });
  await waiting;
  assert.equal(getMessages.mock.callCount(), 1);
  assert.equal(f.destroy.mock.callCount(), 1);
});

test("a client created after cancellation is destroyed without ever connecting", async t => {
  const started = Promise.withResolvers<void>(), created = Promise.withResolvers<TelegramClient>();
  const f = await fixture(t);
  f.factory.mock.mockImplementation(async () => { started.resolve(); return created.promise; });
  let pending: Promise<unknown>;
  const run = f.run(async a => pending = a.getMessages(peer));
  await started.promise;
  f.controller.abort();
  await assert.rejects(run, /已结束/);
  created.resolve(f.client);
  await assert.rejects(pending, /已结束/);
  assert.equal(f.connect.mock.callCount(), 0);
  assert.equal(f.destroy.mock.callCount(), 1);
});
