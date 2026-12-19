import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRuntime } from "../lib/provider-runtime.ts";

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
