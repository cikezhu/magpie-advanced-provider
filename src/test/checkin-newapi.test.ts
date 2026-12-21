import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import { presets } from "../lib/checkin/registry.ts";

const accessToken = "newapi-access-token";
const refreshToken = "session-start.refresh-seed";
const rotatedAccessToken = "newapi-rotated-access-token";
const rotatedRefreshToken = "session-start.refresh-rotated";
const presetId = "newapi";
const withRefresh = JSON.stringify({ access_token: accessToken, new_api_refresh: refreshToken });

const success = (data: unknown, headers?: HeadersInit) => Response.json({ success: true, data }, { headers });
const refreshReply = (access = rotatedAccessToken, refresh = rotatedRefreshToken) => success({
  access_token: access, session: { sid: "session-start.response" },
}, { "set-cookie": `new_api_refresh=${refresh}; Path=/; Secure; HttpOnly; SameSite=Lax` });

type RecordedRequest = { request: Request; url: URL; method: string; body: string };
type Responder = (entry: RecordedRequest) => Response | Promise<Response>;

async function setup(t: TestContext, respond: Responder, configuredCredential = accessToken) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-newapi-checkin-"));
  const original = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const config = {
    id: "newapi-checkin-test",
    baseURL: "https://site/v1",
    key: "inference-key",
    cred: configuredCredential,
    models: { test: {} },
    headers: { cookie: "inference-cookie", "x-api-key": "inference-key" },
    checkin: { type: "preset", preset: presetId } as const,
    stateDir,
  };
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const entry = { request, url: new URL(request.url), method: request.method, body: await request.clone().text() };
    requests.push(entry);
    return respond(entry);
  };
  t.after(async () => {
    globalThis.fetch = original;
    await rm(stateDir, { recursive: true, force: true });
  });
  return { config, requests, run: createProviderCheckin(config), stateDir };
}

function assertAuthenticated(request: Request, token: string) {
  assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
  assert.equal(request.headers.get("x-api-key"), null);
  assert.equal(request.headers.get("cookie")?.includes("inference-cookie") ?? false, false);
}

function assertRefreshRequest(entry: RecordedRequest, token = refreshToken) {
  assert.equal(entry.url.href, "https://site/api/user/auth/refresh");
  assert.equal(entry.method, "POST");
  const cookies = new Map((entry.request.headers.get("cookie") ?? "").split(";").map((part) => {
    const separator = part.indexOf("=");
    return separator < 0 ? [part.trim(), ""] : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
  }));
  assert.equal(cookies.get("new_api_refresh"), token);
  assert.equal(entry.request.headers.get("x-auth-session"), token.split(".", 1)[0]);
  assert.equal(entry.body, "");
  assert.equal(entry.request.headers.get("authorization"), null);
  assert.equal(entry.request.headers.get("x-api-key"), null);
}

function assertStatusRequest(entry: RecordedRequest, token: string) {
  assert.equal(entry.url.origin, "https://site");
  assert.equal(entry.url.pathname, "/api/user/checkin");
  assert.match(entry.url.search, /^\?month=\d{4}-\d{2}$/);
  assert.equal(entry.method, "GET");
  assert.equal(entry.body, "");
  assertAuthenticated(entry.request, token);
}

test("NewAPI通用 preset is registered", () => {
  const preset = presets.get(presetId);
  assert.ok(preset, "NewAPI check-in preset is registered");
  assert.equal(preset.metadata.name, "NewAPI通用");
});

test("plain access token checks status and claims without refresh or persistent state", async (t) => {
  const { config, requests, run, stateDir } = await setup(t, (entry) => {
    if (entry.method === "GET") {
      assertStatusRequest(entry, accessToken);
      return success({ enabled: true, stats: { checked_in_today: false } });
    }
    assert.equal(entry.url.pathname, "/api/user/checkin");
    assert.equal(entry.method, "POST");
    assert.equal(entry.body, "");
    assertAuthenticated(entry.request, accessToken);
    return success({ quota_awarded: 2_500_000 });
  }, `Bearer ${accessToken}`);

  const result = await run();
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 5.0);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin", "POST /api/user/checkin",
  ]);
  assertAuthenticated(requests[1].request, accessToken);
  assert.equal(requests[1].body, "");
  assert.deepEqual(await readdir(stateDir), [], "access-only credentials do not create a session store");
  assert.equal(config.cred, `Bearer ${accessToken}`);
});

test("access-only JSON credential checks status with its configured token", async (t) => {
  const configured = JSON.stringify({ access_token: `Bearer ${accessToken}` });
  const { requests, run, stateDir } = await setup(t, (entry) => {
    assertStatusRequest(entry, accessToken);
    return success({ enabled: true, stats: { checked_in_today: true } });
  }, configured);

  const result = await run();
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin",
  ]);
  assert.deepEqual(await readdir(stateDir), [], "missing new_api_refresh skips private persistence");
});

test("optional refresh credential retries a status 401 and reuses the saved rotated session", async (t) => {
  let refreshes = 0, statuses = 0;
  const { config, requests, run, stateDir } = await setup(t, (entry) => {
    if (entry.url.pathname === "/api/user/auth/refresh") {
      refreshes++;
      assertRefreshRequest(entry, refreshes === 1 ? refreshToken : rotatedRefreshToken);
      return refreshReply(refreshes === 1 ? rotatedAccessToken : "newapi-access-second-rotation",
        refreshes === 1 ? rotatedRefreshToken : "session-start.refresh-latest");
    }
    statuses++;
    const expectedToken = statuses === 1 ? accessToken : rotatedAccessToken;
    assertStatusRequest(entry, expectedToken);
    return statuses === 1 ? new Response(null, { status: 401 })
      : success({ enabled: true, stats: { checked_in_today: true } });
  }, withRefresh);

  assert.equal((await run()).outcome, "done");
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin", "POST /api/user/auth/refresh", "GET /api/user/checkin",
  ]);
  assert.equal(refreshes, 1);
  assert.equal(config.cred, withRefresh, "rotation does not rewrite configured cred");
  const files = (await readdir(join(stateDir, "checkin"))).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  const saved = JSON.parse(await readFile(join(stateDir, "checkin", files[0]), "utf8")).value;
  assert.equal(saved.accessToken, rotatedAccessToken);
  assert.equal(saved.refreshToken, rotatedRefreshToken);

  assert.equal((await createProviderCheckin(config)()).outcome, "done");
  assert.equal(refreshes, 1, "a later run starts with the saved access token");
  assert.equal(statuses, 3);
  assertStatusRequest(requests[3], rotatedAccessToken);
});

test("access-only status 401 fails without attempting refresh", async (t) => {
  const { requests, run, stateDir } = await setup(t, (entry) => {
    assertStatusRequest(entry, accessToken);
    return new Response(null, { status: 401 });
  });

  assert.equal((await run()).outcome, "failed");
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin",
  ]);
  assert.deepEqual(await readdir(stateDir), []);
});

test("raw refresh-like credential is used only as an access token and never exchanged", async (t) => {
  const { requests, run } = await setup(t, (entry) => {
    assertStatusRequest(entry, refreshToken);
    return new Response(null, { status: 401 });
  }, refreshToken);

  assert.equal((await run()).outcome, "failed");
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin",
  ]);
});

test("claim 401 refreshes and saves tokens without replaying the claim POST", async (t) => {
  let refreshes = 0, claims = 0;
  const { config, requests, run, stateDir } = await setup(t, (entry) => {
    if (entry.url.pathname === "/api/user/auth/refresh") {
      refreshes++;
      assertRefreshRequest(entry);
      return refreshReply();
    }
    if (entry.method === "GET") {
      assertStatusRequest(entry, accessToken);
      return success({ enabled: true, stats: { checked_in_today: false } });
    }
    claims++;
    assert.equal(entry.url.pathname, "/api/user/checkin");
    assertAuthenticated(entry.request, accessToken);
    assert.equal(entry.body, "");
    return new Response(null, { status: 401 });
  }, withRefresh);

  assert.equal((await run()).outcome, "failed");
  assert.equal(refreshes, 1);
  assert.equal(claims, 1);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin", "POST /api/user/checkin", "POST /api/user/auth/refresh",
  ]);
  const files = (await readdir(join(stateDir, "checkin"))).filter((name) => name.endsWith(".json"));
  const saved = JSON.parse(await readFile(join(stateDir, "checkin", files[0]), "utf8")).value;
  assert.equal(saved.accessToken, rotatedAccessToken);
  assert.equal(saved.refreshToken, rotatedRefreshToken);
  assert.equal(config.cred, withRefresh);
});

test("disabled NewAPI status is inactive before stats are checked", async (t) => {
  const { requests, run } = await setup(t, (entry) => {
    assertStatusRequest(entry, accessToken);
    return success({ enabled: false });
  });

  assert.equal((await run()).outcome, "inactive");
  assert.equal(requests.length, 1);
});

test("malformed, blank, and invalid optional credentials fail before network access", async (t) => {
  const invalidCredentials = [
    "",
    "   ",
    "{malformed-json",
    JSON.stringify({ access_token: "  " }),
    JSON.stringify({ access_token: accessToken, new_api_refresh: "refresh-without-session-separator" }),
    JSON.stringify({ access_token: accessToken, new_api_refresh: 42 }),
  ];
  for (const value of invalidCredentials) {
    let calls = 0;
    const { run } = await setup(t, () => {
      calls++;
      return refreshReply();
    }, value);
    assert.equal((await run()).outcome, "ineligible");
    assert.equal(calls, 0, `invalid credential reached the upstream: ${value}`);
  }
});

test("blank optional refresh is treated as access-only", async (t) => {
  const configured = JSON.stringify({ access_token: accessToken, new_api_refresh: "  " });
  const { requests, run, stateDir } = await setup(t, (entry) => {
    assertStatusRequest(entry, accessToken);
    return success({ enabled: true, stats: { checked_in_today: true } });
  }, configured);

  assert.equal((await run()).outcome, "done");
  assert.equal(requests.length, 1);
  assert.deepEqual(await readdir(stateDir), []);
});

test("refresh and status failures return safe results", async (t) => {
  const { requests: refreshRequests, run: refreshFailureRun } = await setup(t, (entry) => {
    if (entry.url.pathname === "/api/user/auth/refresh") {
      assertRefreshRequest(entry);
      return Response.json({ success: false, message: "private refresh detail" }, { status: 401 });
    }
    assertStatusRequest(entry, accessToken);
    return new Response(null, { status: 401 });
  }, withRefresh);
  const refreshFailure = await refreshFailureRun();
  assert.equal(refreshFailure.outcome, "failed");
  assert.deepEqual(refreshRequests.map(({ method, url }) => `${method} ${url.pathname}`), [
    "GET /api/user/checkin", "POST /api/user/auth/refresh",
  ]);
  assert.doesNotMatch(JSON.stringify(refreshFailure), /private refresh detail|newapi-access-token|refresh-seed/);

  const { requests: statusRequests, run: statusFailureRun } = await setup(t, (entry) => {
    assertStatusRequest(entry, accessToken);
    return new Response("private status body", { status: 502 });
  });
  const statusFailure = await statusFailureRun();
  assert.equal(statusFailure.outcome, "failed");
  assert.equal(statusRequests.length, 1);
  assert.doesNotMatch(JSON.stringify(statusFailure), /private status body|newapi-access-token/);
});

test("malformed status and claim failures do not expose response details", async (t) => {
  let mode: "malformed-status" | "claim-failure" = "malformed-status";
  const { requests, run } = await setup(t, (entry) => {
    if (entry.method === "GET") {
      assertStatusRequest(entry, accessToken);
      return mode === "malformed-status"
        ? success({ enabled: true, stats: { checked_in_today: "false" } })
        : success({ enabled: true, stats: { checked_in_today: false } });
    }
    assert.equal(entry.method, "POST");
    assertAuthenticated(entry.request, accessToken);
    return new Response("private claim body", { status: 502 });
  });

  const malformedStatus = await run();
  assert.equal(malformedStatus.outcome, "failed");
  assert.equal(requests.filter(({ method }) => method === "POST").length, 0);
  assert.doesNotMatch(JSON.stringify(malformedStatus), /private|newapi-access-token/);

  mode = "claim-failure";
  const claimFailure = await run();
  assert.equal(claimFailure.outcome, "failed");
  assert.equal(requests.filter(({ method }) => method === "POST").length, 1);
  assert.doesNotMatch(JSON.stringify(claimFailure), /private claim body|newapi-access-token/);
});
