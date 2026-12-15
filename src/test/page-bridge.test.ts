import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";

const script = stripTypeScriptTypes(readFileSync(new URL("../page/service-bridge.ts", import.meta.url), "utf8"));
const turn = async () => { await Promise.resolve(); await Promise.resolve(); };
function bridge(embedded = true) {
  const messages: { message: { id: number; method: string; params?: { options: unknown } }; origin: string }[] = [];
  const timers = new Map<number, () => void>();
  let sequence = 0, listener: (event: { data: unknown; source: unknown; origin: string }) => void;
  const root = { dataset: {}, style: { setProperty() {} }, toggleAttribute() {} };
  const window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const parent = embedded ? { postMessage(message: typeof messages[number]["message"], origin: string) { messages.push({ message, origin }); } } : window;
  const sandbox = { window, parent, document: { documentElement: root }, Event,
    dispatchEvent() {}, addEventListener(_name: string, handler: typeof listener) { listener = handler; },
    setTimeout(callback: () => void) { const id = ++sequence; timers.set(id, callback); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    AutocompactHost: undefined as typeof AutocompactHost | undefined };
  runInNewContext(script, sandbox);
  return { host: sandbox.AutocompactHost!, messages, root, timers,
    reply(message: { id: number; result?: unknown; error?: string }, source: unknown = parent, origin = "https://magpie.test") { listener({ data: { magpie: 1, ...message }, source, origin }); },
    expire() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); } };
}

test("standalone reload returns false without contacting a host", async () => {
  const page = bridge(false);
  assert.equal(await page.host.reload(), false);
  assert.equal(page.messages.length, 0);
});

test("verified parent roundtrips the raw options object and shares a single flight", async () => {
  const page = bridge();
  const first = page.host.reload();
  assert.equal(page.host.reload(), first);
  page.reply({ id: 1, result: { dark: true } }, {});
  page.reply({ id: 99, result: { dark: true } });
  await turn();
  assert.equal(page.messages.length, 1);
  page.reply({ id: 1, result: { dark: true } });
  await turn();
  const get = page.messages.at(-1)!;
  assert.equal(get.message.method, "options.get");
  assert.equal(get.origin, "https://magpie.test");
  page.reply({ id: get.message.id, result: { wrong: true } }, {}, "https://magpie.test");
  page.reply({ id: get.message.id, result: { wrong: true } }, undefined, "https://other.test");
  page.reply({ id: get.message.id + 90, result: {} });
  await turn();
  assert.equal(page.messages.length, 2);
  const options = { providers: { preserved: { key: "fixture" } }, unrelated: { nested: [1, 2] } };
  page.reply({ id: get.message.id, result: options });
  await turn();
  const set = page.messages.at(-1)!;
  assert.equal(set.message.method, "options.set");
  assert.equal(set.message.params!.options, options);
  let completed = false;
  void first.then(() => { completed = true; });
  await turn();
  assert.equal(completed, false);
  page.reply({ id: set.message.id, result: null });
  assert.equal(await first, true);
  assert.equal(page.timers.size, 0);
});

test("host errors propagate and request timeouts clean up so reload can be retried", async () => {
  const page = bridge();
  page.reply({ id: 1, result: {} });
  const failure = page.host.reload();
  await turn();
  page.reply({ id: page.messages.at(-1)!.message.id, result: {} });
  await turn();
  page.reply({ id: page.messages.at(-1)!.message.id, error: "rate limited" });
  await assert.rejects(failure, /rate limited/);
  const timeout = page.host.reload();
  await turn();
  const expiredId = page.messages.at(-1)!.message.id;
  page.expire();
  await assert.rejects(timeout, /超时/);
  const retry = page.host.reload();
  await turn();
  const currentId = page.messages.at(-1)!.message.id;
  assert.notEqual(expiredId, currentId);
  page.reply({ id: expiredId, result: { late: true } });
  page.reply({ id: currentId, result: {} });
  await turn();
  page.reply({ id: page.messages.at(-1)!.message.id, result: true });
  assert.equal(await retry, true);
  assert.equal(page.timers.size, 0);
});

test("handshake timeout allows a new handshake and invalid options never overwrite the host", async () => {
  const page = bridge();
  const timeout = page.host.reload();
  page.expire();
  await assert.rejects(timeout, /连接超时/);
  const retry = page.host.reload();
  assert.equal(page.messages.at(-1)!.message.method, "hello");
  page.reply({ id: 1, result: {} });
  await turn();
  page.reply({ id: page.messages.at(-1)!.message.id, result: [] });
  await assert.rejects(retry, /配置无效/);
  assert.equal(page.messages.filter(entry => entry.message.method === "options.set").length, 0);
  assert.equal(page.timers.size, 0);
});
