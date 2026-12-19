import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import type { UpstreamInit } from "../lib/upstream-fallback.ts";

const envelope = (data: unknown, status = 200) => Response.json({ code: 0, data }, { status });
const config = (stateDir: string) => ({ id: "apifuli-test", baseURL: "https://apifuli.com/v1", key: "inference-key", cred: "refresh-seed",
  stateDir, headers: { "x-api-key": "inference-key", "user-agent": "test-agent" }, checkin: { type: "preset", preset: "apifuli" } as const });

async function setup(t: TestContext, respond: (path: string, method: string, request: Request) => Response | Promise<Response>) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-apifuli-"));
  const original = globalThis.fetch, requests: string[] = [];
  globalThis.fetch = async (request: Request, init: UpstreamInit) => {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://apifuli.com");
    assert.equal(init.redirect, "error");
    assert.equal(request.headers.get("x-api-key"), null);
    assert.equal(request.headers.get("authorization"), url.pathname.endsWith("/auth/refresh") ? null : "Bearer panel-access");
    if (!url.pathname.endsWith("/auth/refresh")) assert.equal(request.headers.get("x-user-ui-request"), "1");
    const path = url.pathname.replace("/api/v1/", "");
    requests.push(request.method + " " + path);
    return respond(path, request.method, request);
  };
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
  return { stateDir, requests, config: config(stateDir), run: createProviderCheckin(config(stateDir)) };
}

test("APIFuli refresh-token login claims once and persists token rotation", async (t) => {
  let signed = false;
  const { run, requests, config: settings, stateDir } = await setup(t, async (path, method, req) => {
    if (path === "auth/refresh") {
      assert.deepEqual(await req.json(), { refresh_token: "refresh-seed" });
      return envelope({ access_token: "panel-access", refresh_token: "refresh-rotated", expires_in: 3600 });
    }
    if (path === "redeem/checkin" && method === "GET") return envelope({ enabled: true, checked_in: signed, reward: 2.5, streak_day: 4, next_claim_at: "2027-01-01T00:00:00Z" });
    if (path === "redeem/checkin" && method === "POST") { signed = true; return envelope({ checked_in: true, reward: 2.5 }); }
    assert.fail(path);
  });
  const result = await run();
  assert.deepEqual(result, { outcome: "claimed", credit: 2.5, streak: 4, until: "2027-01-01T00:00:00.000Z", message: "签到成功，获得 2.5 额度" });
  assert.deepEqual(requests, ["POST auth/refresh", "GET redeem/checkin", "POST redeem/checkin", "GET redeem/checkin"]);
  assert.equal(settings.cred, "refresh-seed");
  const directory = join(stateDir, "checkin");
  const file = (await readdir(directory)).find((name) => name.endsWith(".json"));
  assert.ok(file);
  assert.deepEqual(JSON.parse(await readFile(join(directory, file!), "utf8")).value,
    { accessToken: "panel-access", refreshToken: "refresh-rotated" });
});

test("APIFuli already-checked and disabled states never submit a claim", async (t) => {
  let enabled = true;
  const { run, requests } = await setup(t, (path, method) => {
    if (path === "auth/refresh") return envelope({ access_token: "panel-access", refresh_token: "refresh-rotated" });
    assert.equal(method, "GET");
    assert.equal(path, "redeem/checkin");
    return envelope(enabled ? { enabled: true, checked_in: true, consecutive_days: 8 } : { enabled: false, checked_in: false });
  });
  const result = await run();
  assert.equal(result.outcome, "done", JSON.stringify(result));
  enabled = false;
  assert.equal((await run()).outcome, "inactive");
  assert.equal(requests.filter((request) => request === "POST redeem/checkin").length, 0);
});

test("APIFuli does not repeat an ambiguous POST and confirms by reading status", async (t) => {
  let getCount = 0, postCount = 0;
  const { run, requests } = await setup(t, (path, method) => {
    if (path === "auth/refresh") return envelope({ access_token: "panel-access", refresh_token: "refresh-rotated" });
    assert.equal(path, "redeem/checkin");
    if (method === "GET") return envelope({ enabled: true, checked_in: ++getCount > 1, reward: 3 });
    postCount++;
    return envelope({}, 503);
  });
  assert.equal((await run()).outcome, "claimed");
  assert.equal(postCount, 1);
  assert.deepEqual(requests.slice(-3), ["GET redeem/checkin", "POST redeem/checkin", "GET redeem/checkin"]);
});
