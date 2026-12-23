import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAcwCookie,
  createAliyunWafState,
  detectAliyunWafChallenge,
  parseAliyunWafChallenge,
  withAliyunWaf,
  type AliyunWafSolver,
} from "../lib/aliyun-waf.ts";
import { createWafBrowserUserAgent, WAF_BROWSER_UA, wafBrowserChromeMajor, wafBrowserChromeVersion } from "../lib/aliyun-waf-http.ts";

const ACW_ARG1 = "0123456789ABCD3F0123456789abcdef01234567";
const ACW_COOKIE = "acw_sc__v2=02c7186598ab1a508a4f6064e4fa746323ab17c6";
const UA = "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal";

function challengeHtml(overrides: Record<string, unknown> = {}) {
  const info = {
    data: "",
    region: "sgp",
    sceneId: "scene-1",
    token: "waf-token",
    traceid: "trace-1",
    type: "GET",
    userId: "user-id",
    userUserId: "user-user-id",
    ...overrides,
  };
  return [
    "<!doctype html>",
    '<meta name="aliyun_waf_aa" content="meta-aa">',
    '<meta name="aliyun_waf_bb" content="meta-bb">',
    '<script src="/waf/dynamic.js"></script>',
    '<textarea id="aliyun_waf_fa9faf9f45" style="display:none">waf-textarea</textarea>',
    `<textarea id="renderData" style="display:none">var requestInfo = ${JSON.stringify(info)};</textarea>`,
  ].join("");
}

function acwHtml() {
  return `<html><script>var arg1 = '${ACW_ARG1}'; acw_sc__v2();</script></html>`;
}

type Captured = { url: URL; headers: Headers; method: string; body?: string; init: RequestInit };

function mockFetch(handler: (call: Captured) => Response | Promise<Response>) {
  const calls: Captured[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = init?.body == null
      ? undefined
      : typeof init.body === "string" ? init.body
        : init.body instanceof ArrayBuffer ? Buffer.from(init.body).toString("utf8")
          : String(init.body);
    const call: Captured = { url, headers, method: init?.method ?? "GET", body, init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { impl, calls };
}

test("Aliyun WAF computes the legacy acw_sc__v2 cookie", () => {
  assert.equal(computeAcwCookie(ACW_ARG1), ACW_COOKIE);
});

test("Aliyun WAF uses realistic Windows Chrome user agents with matching versions", () => {
  const pattern = /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/;
  for (const userAgent of [WAF_BROWSER_UA, createWafBrowserUserAgent(), createWafBrowserUserAgent()]) assert.match(userAgent, pattern);
  assert.equal(wafBrowserChromeMajor("Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36"), "142");
  assert.equal(wafBrowserChromeVersion("Mozilla/5.0 Chrome/133.0.6943.141 Safari/537.36"), "133.0.6943.141");
});

test("Aliyun WAF recognizes captcha and legacy challenges without matching ordinary HTML", () => {
  const captcha = parseAliyunWafChallenge(challengeHtml());
  assert.equal(captcha?.kind, "captcha");
  if (captcha?.kind === "captcha") {
    assert.equal(captcha.requestInfo.sceneId, "scene-1");
    assert.equal(captcha.requestInfo.token, "waf-token");
    assert.equal(captcha.requestInfo.traceid, "trace-1");
    assert.equal(captcha.metaAa, "meta-aa");
    assert.equal(captcha.metaBb, "meta-bb");
    assert.equal(captcha.textarea, "waf-textarea");
    assert.equal(captcha.scriptSrc, "/waf/dynamic.js");
  }
  const acw = parseAliyunWafChallenge(acwHtml());
  assert.deepEqual(acw, { kind: "acw", arg1: ACW_ARG1 });
  assert.equal(detectAliyunWafChallenge("<html><body>hello</body></html>"), false);
  assert.equal(detectAliyunWafChallenge('{"success":true}'), false);
  assert.equal(detectAliyunWafChallenge("<html>var requestInfo = {\"sceneId\":\"x\"};</html>"), false);
});

test("Aliyun WAF solves a captcha challenge, replays the original request, and caches WAF cookies", async () => {
  const state = createAliyunWafState();
  let solverCalls = 0;
  const solver: AliyunWafSolver = async () => {
    solverCalls++;
    return {
      kind: "captcha",
      cookies: { ssxmod_itna: "itna", ssxmod_itna2: "itna2" },
      params: { u_atoken: "waf-token", u_asig: "certify-id" },
    };
  };
  const { impl, calls } = mockFetch(({ url, headers }) => {
    if (url.searchParams.get("u_asig") === "certify-id") {
      assert.equal(headers.get("authorization"), "Bearer business-secret");
      assert.equal(headers.get("user-agent"), UA);
      const cookie = headers.get("cookie") ?? "";
      assert.match(cookie, /business=1/);
      assert.match(cookie, /acw_tc=challenge-tc/);
      assert.match(cookie, /ssxmod_itna=itna/);
      assert.match(cookie, /ssxmod_itna2=itna2/);
      assert.equal(url.searchParams.get("u_atoken"), "waf-token");
      assert.equal(url.searchParams.get("u_asig"), "certify-id");
      assert.equal(url.searchParams.get("keep"), "yes");
      const responseHeaders = new Headers({ "content-type": "application/json" });
      responseHeaders.append("set-cookie", "acw_sc__v3=verified; Path=/; HttpOnly");
      responseHeaders.append("set-cookie", "ssxmod_itna2=replayed; Path=/");
      return new Response(JSON.stringify({ success: false }), { status: 401, headers: responseHeaders });
    }
    return new Response(challengeHtml(), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "acw_tc=challenge-tc; Path=/; HttpOnly",
      },
    });
  });
  const url = "https://agentrouter.org/api/user/self?keep=yes&u_atoken=old&u_asig=old";
  const response = await withAliyunWaf(url, {
    method: "GET",
    headers: { Authorization: "Bearer business-secret", "User-Agent": UA, Cookie: "business=1" },
  }, { fetchImpl: impl, solver, state });
  assert.equal(response.status, 401);
  assert.equal(solverCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.searchParams.get("u_atoken"), "old");
  assert.equal(calls[1].url.searchParams.get("u_atoken"), "waf-token");
  assert.equal(calls[1].url.searchParams.get("u_asig"), "certify-id");

  const second = mockFetch(() => Response.json({ ok: true }));
  const response2 = await withAliyunWaf("https://agentrouter.org/api/user/self", {
    headers: { Authorization: "Bearer business-secret", Cookie: "business=1" },
  }, { fetchImpl: second.impl, solver, state });
  assert.equal(response2.status, 200);
  assert.equal(solverCalls, 1);
  const cookie = second.calls[0].headers.get("cookie") ?? "";
  assert.match(cookie, /business=1/);
  assert.match(cookie, /acw_tc=challenge-tc/);
  assert.match(cookie, /ssxmod_itna=itna/);
  assert.match(cookie, /ssxmod_itna2=replayed/);
  assert.match(cookie, /acw_sc__v3=verified/);
});

test("Aliyun WAF shares one verification between concurrent requests", async () => {
  const state = createAliyunWafState();
  let solverCalls = 0;
  const solver: AliyunWafSolver = async () => {
    solverCalls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      kind: "captcha",
      cookies: { ssxmod_itna: "itna" },
      params: { u_atoken: "waf-token", u_asig: "certify-id" },
    };
  };
  let replays = 0;
  const { impl } = mockFetch(({ url, headers }) => {
    if (url.searchParams.has("u_asig")) {
      replays++;
      return new Response("{}", {
        status: 401,
        headers: { "content-type": "application/json", "set-cookie": "acw_sc__v3=verified; Path=/" },
      });
    }
    if ((headers.get("cookie") ?? "").includes("acw_sc__v3=verified")) return Response.json({ ok: true });
    return new Response(challengeHtml(), { status: 200, headers: { "content-type": "text/html" } });
  });
  const [first, second] = await Promise.all([
    withAliyunWaf("https://agentrouter.org/api/user/self", { headers: { "User-Agent": UA } }, { fetchImpl: impl, solver, state }),
    withAliyunWaf("https://agentrouter.org/api/user/self", { headers: { "User-Agent": UA } }, { fetchImpl: impl, solver, state }),
  ]);
  assert.equal(first.status, 401);
  assert.equal(second.status, 200);
  assert.equal(solverCalls, 1);
  assert.equal(replays, 1);
});

test("Aliyun WAF preserves POST JSON bodies and original content headers on replay", async () => {
  const body = JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "probe" }] });
  const challenge = challengeHtml({ type: "POST", data: Buffer.from(body, "utf8").toString("base64") });
  const { impl, calls } = mockFetch(({ url, method, body: replayBody, headers }) => {
    if (url.searchParams.has("u_asig")) {
      assert.equal(method, "POST");
      assert.equal(replayBody, body);
      assert.equal(headers.get("content-type"), "application/json");
      assert.equal(headers.get("authorization"), "Bearer inference-key");
      assert.equal(url.searchParams.get("u_asig"), "certify-id");
      return Response.json({ ok: true });
    }
    return new Response(challenge, { status: 200, headers: { "content-type": "text/html" } });
  });
  const solver: AliyunWafSolver = async () => ({
    kind: "captcha",
    cookies: { ssxmod_itna: "itna" },
    params: { u_atoken: "waf-token", u_asig: "certify-id" },
  });
  const response = await withAliyunWaf("https://agentrouter.org/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer inference-key" },
    body,
  }, { fetchImpl: impl, solver, state: createAliyunWafState() });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test("Aliyun WAF keeps original credentials away from the solver context", async () => {
  let captured: unknown;
  const solver: AliyunWafSolver = async (context) => {
    captured = context;
    return {
      kind: "captcha",
      cookies: { ssxmod_itna: "itna" },
      params: { u_atoken: "waf-token", u_asig: "certify-id" },
    };
  };
  const { impl } = mockFetch(({ url }) => url.searchParams.has("u_asig")
    ? Response.json({ ok: true })
    : new Response(challengeHtml(), { status: 200, headers: { "content-type": "text/html" } }));
  await withAliyunWaf("https://agentrouter.org/api/user/self", {
    headers: { Authorization: "Bearer solver-must-not-see", "X-API-Key": "solver-key" },
  }, { fetchImpl: impl, solver, state: createAliyunWafState() });
  assert.ok(captured && typeof captured === "object");
  assert.equal(Object.hasOwn(captured as object, "headers"), false);
  const text = JSON.stringify(captured);
  assert.doesNotMatch(text, /solver-must-not-see|solver-key/);
});

test("Aliyun WAF returns the challenge response when solving fails", async () => {
  const html = challengeHtml();
  const { impl } = mockFetch(() => new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
  const solver: AliyunWafSolver = async () => { throw new Error("boom"); };
  const response = await withAliyunWaf("https://agentrouter.org/api/user/self", {}, {
    fetchImpl: impl, solver, state: createAliyunWafState(), maxAttempts: 1,
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), html);
});

test("Aliyun WAF handles legacy ACW challenges without loading a DOM", async () => {
  const { impl, calls } = mockFetch(({ headers }) => {
    if ((headers.get("cookie") ?? "").includes(ACW_COOKIE)) return Response.json({ ok: true });
    return new Response(acwHtml(), { status: 200, headers: { "content-type": "text/html" } });
  });
  const response = await withAliyunWaf("https://agentrouter.org/api/user/self", {
    headers: { Cookie: "business=1" },
  }, { fetchImpl: impl, state: createAliyunWafState() });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  const cookie = calls[1].headers.get("cookie") ?? "";
  assert.match(cookie, /business=1/);
  assert.match(cookie, /acw_sc__v2=02c7186598ab1a508a4f6064e4fa746323ab17c6/);
});

test("Aliyun WAF leaves non-HTML responses untouched", async () => {
  const original = Response.json({ ok: true });
  const { impl, calls } = mockFetch(() => original);
  let solverCalls = 0;
  const response = await withAliyunWaf("https://agentrouter.org/api/user/self", {}, {
    fetchImpl: impl,
    solver: async () => { solverCalls++; throw new Error("must not solve"); },
    state: createAliyunWafState(),
  });
  assert.equal(response, original);
  assert.equal(calls.length, 1);
  assert.equal(solverCalls, 0);
});
