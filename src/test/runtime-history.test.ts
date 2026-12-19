import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRuntime, virtualPoolKeyId } from "../lib/provider-runtime.ts";

test("provider runtime records successful and failed requests in SQLite across runtime restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => ++upstreamCalls === 1
    ? Response.json({ id: "response-one", status: "completed", output: [] })
    : Response.json({ error: { message: "upstream failure" } }, { status: 503 });
  const options = { providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], balance: false } } };
  const start = () => prepareRuntime(options, { requestHistoryFile: file });
  const call = (runtime: ReturnType<typeof start>) => runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: [{ role: "user", content: "hello" }] }),
  }));
t.after(async () => { globalThis.fetch = previous; await rm(directory, { recursive: true, force: true }); });
  const first = start();
  const success = await call(first);
  await success.text();
  const failure = await call(first);
  await failure.text();
  const history = (await first.overview())[0].history;
  assert.equal(history.length, 1);
  assert.equal(history[0].successCount, 1);
  assert.equal(history[0].failureCount, 1);
  await first.retire();
  const reopened = start();
  assert.deepEqual((await reopened.overview())[0].history, history);
  await reopened.retire();
});

test("pool fallback records one final attribution under the selected virtual key without storing secrets", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-pool-history-"));
  const previous = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    seen.push(key);
    return key === "secret-b" ? Response.json({ id: "ok", status: "completed", output: [] }) : new Response("no", { status: 401 });
  };
  const provider = { baseURL: "https://example.test/v1", stateDir: join(directory, "sessions"), balance: false, retry: { initialDelayMs: 0 },
    key: { id: "team", keys: [{ key: "secret-a", cred: "cred-a" }, { key: "secret-b", cred: "cred-b" }] }, models: ["m"] };
  const historyFile = join(directory, "history", "requests.sqlite");
  const runtime = prepareRuntime({ providers: { pool: provider } }, { requestHistoryFile: historyFile });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const parentId = runtime.slots[0]!.accounts[0].keyId;
  const response = await runtime.forward("pool", parentId, new Request(`http://127.0.0.1/internal/providers/pool/accounts/${parentId}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "test" }),
  }));
  assert.equal(response.status, 200);
  await response.text();
  const overview = await runtime.overview();
  const first = overview.find((item) => item.keyId === virtualPoolKeyId(parentId, 0))!;
  const second = overview.find((item) => item.keyId === virtualPoolKeyId(parentId, 1))!;
  assert.equal(first.history.length, 0);
  assert.equal(second.history[0].successCount, 1);
  assert.equal(second.history[0].failureCount, 0);
  assert.deepEqual(seen, ["secret-a", "secret-b"]);
  assert.doesNotMatch(JSON.stringify(overview), /secret-a|secret-b|cred-a|cred-b/);
  await runtime.retire();
  const reordered = prepareRuntime({ providers: { pool: { ...provider, key: { ...provider.key, keys: [...provider.key.keys].reverse() } } } }, { requestHistoryFile: historyFile });
  t.after(() => reordered.retire());
  const after = await reordered.overview();
  assert.deepEqual(after[0].history, second.history);
  assert.deepEqual(after[1].history, []);
  await reordered.retire();
});
