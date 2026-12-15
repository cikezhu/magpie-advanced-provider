import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServiceState, readOptions } from "../lib/service-config.ts";
import { TelegramLogins } from "../lib/telegram/login.ts";
import type { ProviderOptions } from "../lib/provider-runtime.ts";

const registry = { apiId: 1, apiHash: "a".repeat(32), accounts: ["one"] };

test("private state saves layered JSON, detects conflicts and reloads without pagePort", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  let configured: unknown;
  const logins = new TelegramLogins();
  const configure = logins.configure.bind(logins);
  logins.configure = value => { configured = value; configure(value); };
  const state = await createServiceState(directory, logins);
  const original = state.current.revision;
  const empty: ProviderOptions = { providers: {} };
  assert.deepEqual(state.current.options, empty);
  const input = { pagePort: 37462, global: { telegramAccounts: registry }, providers: {} };
  const results = await Promise.allSettled([state.save(input, original), state.save({}, original)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.notEqual(state.current.revision, original);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "options.json"), "utf8")), { global: { telegramAccounts: registry }, providers: {} });
  assert.deepEqual(await readOptions(directory), state.current.options);
  const revision = state.current.revision, runtime = state.current.runtime;
  await assert.rejects(state.save({ providers: { broken: {} } }, revision), /校验失败/);
  await assert.rejects(state.save({ providers: { broken: { key: "fake", baseURL: "https://example.test/v1", models: ["m"], summary: { provider: "missing" } } } }, revision), /校验失败/);
  assert.equal(state.current.revision, revision);
  assert.equal(state.current.runtime, runtime);
  assert.deepEqual(state.current.options.global?.telegramAccounts, registry);
  assert.deepEqual(configured, registry);
  const next = await state.save({ providers: {} }, revision);
  assert.notEqual(next.revision, revision);
  await state.close();
  const restart = await createServiceState(directory, new TelegramLogins());
  assert.deepEqual(restart.current.options, { providers: {} });
  assert.notEqual(restart.current.revision, next.revision);
  await restart.close();
});

test("runtime saves preserve registration identity while ordered public registrations rotate it", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-registration-")), directory = join(parent, "private");
  const state = await createServiceState(directory, new TelegramLogins());
  t.after(async () => { await state.close(); await rm(parent, { recursive: true, force: true }); });
  const options: ProviderOptions = { global: { advancedAutoCheckin: "legacy" }, templates: { old: { advancedAutoCheckin: true } }, providers: { a: {
    baseURL: "https://example.test/v1", key: [{ id: "stable", key: "secret-one", cred: "credential-one" }],
    advancedAutoCheckin: false, models: { m: { headers: { "x-secret": "header-one" } } },
  } } };
  const save = (input: ProviderOptions) => state.save(input, state.current.revision);
  assert.equal((await save(options)).registrationChanged, true);
  const registration = state.current.registrationRevision;
  const runtimeOnly = structuredClone(options);
  Object.assign(runtimeOnly.providers!.a, { baseURL: "https://other.test/v1", balance: false, maxMessages: 10,
    key: [{ id: "stable", key: "secret-two", cred: "credential-two" }], checkin: { type: "code", source: 'return { outcome: "done" };' } });
  runtimeOnly.providers!.a.models.m.headers["x-secret"] = "header-two";
  const saved = await save(runtimeOnly);
  assert.equal(saved.registrationChanged, false);
  assert.equal(state.current.registrationRevision, registration);
  assert.equal(Object.hasOwn(saved, "registrationShape"), false);
  assert.equal(Object.hasOwn(saved.options.global!, "advancedAutoCheckin"), false);
  assert.equal(Object.hasOwn(saved.options.templates!.old, "advancedAutoCheckin"), false);
  assert.equal(Object.hasOwn(saved.options.providers!.a, "advancedAutoCheckin"), false);
  assert.equal(options.global!.advancedAutoCheckin, "legacy", "import does not mutate caller");
  for (const change of [
    (p: ProviderOptions) => { p.providers!.a.name = "Renamed"; },
    (p: ProviderOptions) => { p.providers!.a.models.m.headers = {}; },
    (p: ProviderOptions) => { p.providers!.a.models.m.reasoning = true; },
    (p: ProviderOptions) => { p.providers!.a.key = [{ id: "other", key: "secret-two" }]; },
    (p: ProviderOptions) => { p.providers!.a.protocol = "chat"; },
  ]) {
    const next = structuredClone(state.current.options), previous = state.current.registrationRevision;
    change(next);
    assert.equal((await save(next)).registrationChanged, true);
    assert.notEqual(state.current.registrationRevision, previous);
  }
  const implicit = structuredClone(state.current.options);
  implicit.providers!.a.key = ["first-secret", "second-secret"];
  await save(implicit);
  implicit.providers!.a.key.reverse();
  assert.equal((await save(implicit)).registrationChanged, true, "implicit positional accounts cannot silently swap identity");
});

test("invalid private input remains unchanged and safe errors redact content", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-bad-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  await readOptions(directory);
  for (const text of ["{secret-invalid", "null", "[]", '{"providers":{"a":{"key":"secret"}}}']) {
    await writeFile(join(directory, "options.json"), text);
    await assert.rejects(readOptions(directory), error => error instanceof Error && error.message.includes(directory) && !error.message.includes("secret"));
    assert.equal(await readFile(join(directory, "options.json"), "utf8"), text);
  }
  await rm(join(directory, "options.json"));
  await mkdir(join(directory, "options.json"));
  await assert.rejects(readOptions(directory));
});

test("precommit I/O failure keeps runtime and version, then queue recovers", async t => {
  const parent = await mkdtemp(join(tmpdir(), "service-config-io-"));
  const directory = join(parent, "private");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const state = await createServiceState(directory, new TelegramLogins());
  const snapshot = state.current;
  await mkdir(join(directory, "options.json"));
  await assert.rejects(state.save({ providers: {} }, snapshot.revision), /保存失败/);
  assert.equal(state.current, snapshot);
  await rm(join(directory, "options.json"), { recursive: true });
  await state.save({ providers: {} }, snapshot.revision);
  await state.close();
});
