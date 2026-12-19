import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestHistoryStore, REQUEST_HISTORY_BUCKET_MS, REQUEST_HISTORY_WINDOW_MS } from "../lib/request-history.ts";

test("request history aggregates per account and 30-minute bucket, persists, and prunes beyond 30 days", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-request-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS + 1234;
  const old = now - REQUEST_HISTORY_WINDOW_MS - REQUEST_HISTORY_BUCKET_MS;
  const store = new RequestHistoryStore(file);
  await store.record("provider-a", "account-a", true, old);
  await store.record("provider-a", "account-a", true, now - 1000);
  await store.record("provider-a", "account-a", false, now - 500);
  await store.record("provider-a", "account-a", false, now + REQUEST_HISTORY_BUCKET_MS);
  await store.record("provider-b", "account-a", true, now - 1000);
  const result = await store.read("provider-a", "account-a", now);
  assert.deepEqual(result, [{ at: Math.floor(now / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS, successCount: 1, failureCount: 1 }]);
  assert.deepEqual(await store.read("provider-a", "missing", now), []);
  await store.close();
  const reopened = new RequestHistoryStore(file);
  assert.deepEqual(await reopened.read("provider-a", "account-a", now), result);
  await reopened.close();
});
