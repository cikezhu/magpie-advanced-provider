import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CFSOLVE_BINARY_NAME, CFSOLVE_RELEASE_DOWNLOAD, CFSOLVE_RELEASE_LATEST, CfsolveSolver, cfsolveAssetName, configFromEnv,
  normalizeConfig, normalizeProxyUrl, parseProfileInfo, readProfileInfo, resolveCfsolveRelease,
  resolveCfsolveRuntime, runCfsolveProcess, solverFor, SolverError,
  type CfsolveInvocation, type CfsolveRunOptions, type CfsolveRunner,
} from "../lib/solver/index.ts";

async function flush(turns = 10) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

const solverConfig = { binary: "/fake/challenge", profile: "/fake/profile.json", threads: 1, useProxy: false, proxyFile: "/missing" };
const PROFILE = {
  transport: {
    profile: "safari_ios_26.2",
    headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1" },
    requests: { headers: { navigation: ["accept-language: en-US,en;q=0.9"] } },
  },
};

async function writeProfile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "solver-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "profile.json");
  await writeFile(path, JSON.stringify(PROFILE));
  return path;
}

function storedZip(entries: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function storedTarGz(entries: { name: string; data: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data);
    const header = Buffer.alloc(512);
    name.copy(header, 0, 0, Math.min(name.length, 100));
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header[156] = 0x30;
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.fill(0x20, 148, 156);
    const checksum = [...header].reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function fakeRunner(stdout: string, seen?: { invocations: CfsolveInvocation[]; options: CfsolveRunOptions[] }): CfsolveRunner {
  return async (invocation, options) => {
    seen?.invocations.push(invocation);
    seen?.options.push(options);
    assert.ok((await stat(invocation.directory)).isDirectory());
    return { stdout, stderr: "" };
  };
}

test("solver config resolves cfsolve defaults and environment overrides", () => {
  const defaults = normalizeConfig();
  assert.equal(defaults.binary, undefined);
  assert.equal(defaults.profile, undefined);
  assert.match(defaults.cacheDir, /cfsolve$/);
  assert.equal(defaults.threads, 4);
  assert.equal(defaults.useProxy, false);
  assert.throws(() => normalizeConfig({ threads: 0 }), /threads/);
  const env = configFromEnv({
    CFSOLVE_BIN: "C:\\cfsolve\\challenge.exe", CFSOLVE_PROFILE: "C:\\profiles\\chrome.json",
    CFSOLVE_CACHE_DIR: "C:\\cache\\cfsolve", CFSOLVE_TAG: "v1.0.0",
    CFSOLVE_THREADS: "2", CFSOLVE_PROXY: "1", CFSOLVE_PROXY_FILE: "/tmp/proxies.txt", CFSOLVE_DEBUG: "true",
  });
  assert.equal(env.binary, "C:\\cfsolve\\challenge.exe");
  assert.equal(env.profile, "C:\\profiles\\chrome.json");
  assert.equal(env.cacheDir, "C:\\cache\\cfsolve");
  assert.equal(env.releaseTag, "v1.0.0");
  assert.equal(env.threads, 2);
  assert.equal(env.useProxy, true);
  assert.equal(env.proxyFile, "/tmp/proxies.txt");
  assert.equal(env.debug, true);
});

test("proxy URLs normalize to the forms cfsolve accepts", () => {
  assert.equal(normalizeProxyUrl("http://user:pass@1.2.3.4:8080"), "http://user:pass@1.2.3.4:8080");
  assert.equal(normalizeProxyUrl("1.2.3.4:8080:user:pass"), "http://user:pass@1.2.3.4:8080");
  assert.equal(normalizeProxyUrl("socks5h://1.2.3.4:1080"), "socks5h://1.2.3.4:1080");
  assert.throws(() => normalizeProxyUrl("ftp://1.2.3.4:21"), /代理协议/);
});

test("fingerprint parsing extracts the profile identity, user agent and language", async (t) => {
  const info = await readProfileInfo(await writeProfile(t));
  assert.equal(info.name, "safari_ios_26.2");
  assert.match(info.userAgent, /iPhone/);
  assert.match(info.acceptLanguage, /en-US/);
  assert.deepEqual(parseProfileInfo({
    transport: { profile: "chrome-120", headers: { "user-agent": "UA/1" }, requests: { headers: { navigation: ["accept-language: zh-CN,zh;q=0.9"] } } },
  }), { name: "chrome-120", userAgent: "UA/1", acceptLanguage: "zh-CN,zh;q=0.9" });
  assert.throws(() => parseProfileInfo({ transport: {} }, "x.json"), /User-Agent/);
});

test("turnstile invokes cfsolve with a blank page, sitekey, widget options and proxy", async () => {
  const seen = { invocations: [] as CfsolveInvocation[], options: [] as CfsolveRunOptions[] };
  const solver = new CfsolveSolver(solverConfig, fakeRunner("token-value\n", seen));
  const result = await solver.turnstile({
    url: "https://example.com/login", sitekey: "0xKEY", action: "login", cdata: "custom",
    proxy: "1.2.3.4:8080:user:pass", timeoutMs: 1234,
  });
  assert.equal(result.token, "token-value");
  assert.equal(result.method, "cfsolve");
  assert.ok(result.elapsedTime >= 0);
  const invocation = seen.invocations[0];
  assert.equal(invocation.operation, "turnstile");
  assert.equal(invocation.binary, "/fake/challenge");
  assert.equal(invocation.proxy, "http://user:pass@1.2.3.4:8080");
  assert.deepEqual(invocation.args.slice(0, 5), ["--page", "https://example.com/login", invocation.directory, "--solve", "--fingerprint"]);
  assert.ok(invocation.args.includes("--sitekey"));
  assert.ok(invocation.args.includes("0xKEY"));
  assert.ok(invocation.args.includes("--blank-page"));
  assert.ok(invocation.args.includes("--action"));
  assert.ok(invocation.args.includes("login"));
  assert.ok(invocation.args.includes("--cdata"));
  assert.ok(invocation.args.includes("custom"));
  assert.ok(invocation.args.includes("--proxy"));
  assert.equal(seen.options[0].timeoutMs, 1234);
  await assert.rejects(stat(invocation.directory), { code: "ENOENT" });
});

test("turnstile validates options and rejects empty output", async () => {
  const solver = new CfsolveSolver(solverConfig, fakeRunner(""));
  await assert.rejects(solver.turnstile({ url: "ftp://example.com", sitekey: "key" }), /url/);
  await assert.rejects(solver.turnstile({ url: "https://example.com", sitekey: " " }), /sitekey/);
  await assert.rejects(solver.turnstile({ url: "https://example.com", sitekey: "key", timeoutMs: 99 }), /timeoutMs/);
  await assert.rejects(solver.turnstile({ url: "https://example.com", sitekey: "key" }), /未返回 Turnstile token/);
  const clearance = new CfsolveSolver(solverConfig, fakeRunner("cf_clearance=abc\n"));
  await assert.rejects(clearance.turnstile({ url: "https://example.com", sitekey: "key" }), /cf_clearance/);
});

test("cfClearance parses cfsolve output and returns profile metadata", async (t) => {
  const seen = { invocations: [] as CfsolveInvocation[], options: [] as CfsolveRunOptions[] };
  const solver = new CfsolveSolver({ ...solverConfig, profile: await writeProfile(t) }, fakeRunner("noise\ncf_clearance=cookie-value\n", seen));
  const bundle = await solver.cfClearance({ url: "https://protected.example/page", proxy: "socks5h://1.2.3.4:1080", timeoutMs: 1500 });
  assert.equal(bundle.clearance.name, "cf_clearance");
  assert.equal(bundle.clearance.value, "cookie-value");
  assert.equal(bundle.clearance.domain, "protected.example");
  assert.equal(bundle.clearance.secure, true);
  assert.equal(bundle.cookie, "cf_clearance=cookie-value");
  assert.deepEqual(bundle.cookies, [bundle.clearance]);
  assert.match(bundle.userAgent, /iPhone/);
  assert.equal(bundle.headers["User-Agent"], bundle.userAgent);
  assert.match(bundle.headers["Accept-Language"], /en-US/);
  assert.match(bundle.warning, /bound to the fingerprint profile/);
  assert.equal(bundle.proxy, "socks5h://1.2.3.4:1080");
  assert.equal(seen.invocations[0].operation, "cfClearance");
  assert.equal(seen.options[0].timeoutMs, 1500);
  assert.ok(!seen.invocations[0].args.includes("--sitekey"));
  assert.ok(!seen.invocations[0].args.includes("--blank-page"));
});

test("cfClearance fails when cfsolve reports no output", async (t) => {
  const solver = new CfsolveSolver({ ...solverConfig, profile: await writeProfile(t) }, fakeRunner(""));
  await assert.rejects(solver.cfClearance({ url: "https://protected.example" }), /未返回 cf_clearance/);
});

test("release resolution maps platforms and reads the latest tag from the redirect", async () => {
  const calls: { url: string; method?: string; redirect?: RequestRedirect }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, redirect: init?.redirect });
    return new Response(null, { status: 302, headers: { location: "https://github.com/originalFactor/cfsolve/releases/tag/v1.2.3" } });
  }) as typeof fetch;
  const release = await resolveCfsolveRelease({ platform: "win32", arch: "x64", fetchImpl: fakeFetch });
  assert.deepEqual(release, {
    tag: "v1.2.3",
    asset: "cfsolve-windows-x86_64.zip",
    url: "https://github.com/originalFactor/cfsolve/releases/download/v1.2.3/cfsolve-windows-x86_64.zip",
  });
  assert.deepEqual(calls, [{ url: CFSOLVE_RELEASE_LATEST, method: "HEAD", redirect: "manual" }]);
  const linux = await resolveCfsolveRelease({
    platform: "linux", arch: "x64", tag: "v2.0.0",
    fetchImpl: (() => { throw new Error("tag should skip redirect lookup"); }) as typeof fetch,
  });
  assert.equal(linux.asset, "cfsolve-linux-x86_64.tar.gz");
  assert.equal(linux.url, "https://github.com/originalFactor/cfsolve/releases/download/v2.0.0/cfsolve-linux-x86_64.tar.gz");
  assert.throws(() => cfsolveAssetName("darwin", "x64"), /不支持/);
  assert.throws(() => cfsolveAssetName("win32", "arm64"), /不支持/);
});

test("runtime reuses cached releases and skips downloads for explicit overrides", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "solver-cache-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const install = join(cacheDir, "releases", "v1.2.3");
  await mkdir(join(install, "profiles"), { recursive: true });
  await writeFile(join(install, CFSOLVE_BINARY_NAME), "binary");
  await writeFile(join(install, "profiles", "safari-26-ios.json"), "{}");
  await writeFile(join(cacheDir, "current.json"), JSON.stringify({ tag: "v1.2.3" }));
  const noFetch = (() => { throw new Error("cache should be reused"); }) as typeof fetch;
  const runtime = await resolveCfsolveRuntime(normalizeConfig({ cacheDir }), noFetch);
  assert.deepEqual(runtime, { binary: join(install, CFSOLVE_BINARY_NAME), profile: join(install, "profiles", "safari-26-ios.json") });
  const override = await resolveCfsolveRuntime(normalizeConfig({ cacheDir, binary: "B", profile: "P" }), noFetch);
  assert.deepEqual(override, { binary: "B", profile: "P" });
});

test("runtime downloads and extracts the release archive on first use", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "solver-download-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const archive = process.platform === "win32"
    ? storedZip([
      { name: CFSOLVE_BINARY_NAME, data: "binary" },
      { name: "profiles/safari-26-ios.json", data: JSON.stringify(PROFILE) },
      { name: "profiles/safari-26-ios/answers.json", data: "{}" },
    ])
    : storedTarGz([
      { name: CFSOLVE_BINARY_NAME, data: "binary" },
      { name: "profiles/safari-26-ios.json", data: JSON.stringify(PROFILE) },
      { name: "profiles/safari-26-ios/answers.json", data: "{}" },
    ]);
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === CFSOLVE_RELEASE_LATEST) {
      return new Response(null, { status: 302, headers: { location: "https://github.com/originalFactor/cfsolve/releases/tag/v9.9.9" } });
    }
    return new Response(new Uint8Array(archive), { status: 200 });
  }) as typeof fetch;
  const runtime = await resolveCfsolveRuntime(normalizeConfig({ cacheDir }), fakeFetch);
  assert.equal(runtime.binary, join(cacheDir, "releases", "v9.9.9", CFSOLVE_BINARY_NAME));
  assert.equal(runtime.profile, join(cacheDir, "releases", "v9.9.9", "profiles", "safari-26-ios.json"));
  assert.equal(await readFile(runtime.binary, "utf8"), "binary");
  await access(join(cacheDir, "current.json"));
  assert.deepEqual(calls, [CFSOLVE_RELEASE_LATEST, `${CFSOLVE_RELEASE_DOWNLOAD}/v9.9.9/${cfsolveAssetName()}`]);
  const cached = await resolveCfsolveRuntime(normalizeConfig({ cacheDir }), (() => { throw new Error("cache should be reused"); }) as typeof fetch);
  assert.deepEqual(cached, runtime);
});

test("cfsolve solver limits concurrent invocations", async () => {
  const gate = Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>();
  let active = 0, maxActive = 0, calls = 0;
  const runner: CfsolveRunner = async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    if (calls === 1) firstStarted.resolve();
    await gate.promise;
    active--;
    return { stdout: "token\n", stderr: "" };
  };
  const solver = new CfsolveSolver(solverConfig, runner);
  const first = solver.turnstile({ url: "https://example.com/a", sitekey: "key" });
  await firstStarted.promise;
  const second = solver.turnstile({ url: "https://example.com/b", sitekey: "key" });
  await flush();
  assert.equal(calls, 1, "second solve waits for the only slot");
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((entry) => entry.token), ["token", "token"]);
  assert.equal(maxActive, 1);
});

test("solverFor exposes a frozen API bound to the check-in deadline", async () => {
  const api = solverFor(AbortSignal.abort());
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api).sort(), ["cfClearance", "turnstile"]);
  await assert.rejects(api.turnstile({ url: "https://example.com", sitekey: "key" }), (error: unknown) => (error as Error).name === "AbortError");
  await assert.rejects(api.cfClearance({ url: "https://example.com" }), (error: unknown) => (error as Error).name === "AbortError");
});

test("process runner captures stdout, maps failures and enforces timeout and abort", async () => {
  const base = {
    binary: process.execPath, profile: "/missing", directory: "/tmp/unused", operation: "cfClearance" as const, url: "https://example.com",
  };
  const ok = await runCfsolveProcess({ ...base, args: ["-e", "process.stdout.write('cf_clearance=abc\\n')"] }, { timeoutMs: 5000 });
  assert.equal(ok.stdout, "cf_clearance=abc\n");
  const failed = await runCfsolveProcess({ ...base, args: ["-e", "console.error('no challenge'); process.exit(1)"] }, { timeoutMs: 5000 })
    .catch((error: unknown) => error);
  assert.ok(failed instanceof SolverError);
  assert.match(failed.message, /cfsolve 求解失败/);
  assert.match(failed.message, /no challenge/);

  const timedOut = runCfsolveProcess({ ...base, args: ["-e", "setTimeout(() => {}, 10000)"] }, { timeoutMs: 100 });
  await assert.rejects(timedOut, (error: unknown) => {
    assert.ok(error instanceof SolverError);
    assert.equal(error.name, "SolverTimeoutError");
    return true;
  });

  const controller = new AbortController();
  const pending = runCfsolveProcess({ ...base, args: ["-e", "setTimeout(() => {}, 10000)"] }, { timeoutMs: 5000, signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(pending, (error: unknown) => (error as Error).name === "AbortError");
});
