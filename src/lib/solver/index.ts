// Public solver API backed by cfsolve (pure requests + algorithm, no browser).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configFromEnv, normalizeConfig, normalizeProxyUrl, parseProfileInfo, pickProxy, readProfileInfo, resolveCfsolveRuntime,
  runCfsolveProcess,
  type CfsolveInvocation, type CfsolveRunner, type CfsolveRunResult, type CfsolveRuntime, type ProfileInfo, type SolverConfig,
} from "./cfsolve.ts";
import { Semaphore, SolverError, throwIfAborted } from "./util.ts";

export type {
  CfsolveInvocation, CfsolveRunOptions, CfsolveRunner, CfsolveRunResult, CfsolveRuntime, ProfileInfo, SolverConfig,
} from "./cfsolve.ts";
export {
  CFSOLVE_BINARY_NAME, CFSOLVE_PROFILE_RELATIVE, CFSOLVE_RELEASE_DOWNLOAD, CFSOLVE_RELEASE_LATEST, cfsolveAssetName,
  configFromEnv, DEFAULT_CACHE_DIR, DEFAULT_PROXY_FILE, normalizeConfig, normalizeProxyUrl, parseProfileInfo, pickProxy,
  readProfileInfo, resolveCfsolveRelease, resolveCfsolveRuntime, runCfsolveProcess,
  type CfsolveRelease, type ResolveReleaseOptions,
} from "./cfsolve.ts";
export { SolverError } from "./util.ts";

export const DEFAULT_TIMEOUT_MS = 60000;
export const REPLAY_WARNING = "cf_clearance is bound to the fingerprint profile's IP, TLS fingerprint and User-Agent. "
  + "Replay only from the same IP, with bundle.headers / bundle.userAgent.";

export interface TurnstileOptions {
  url: string;
  sitekey: string;
  action?: string;
  cdata?: string;
  timeoutMs?: number;
  proxy?: string;
  signal?: AbortSignal;
}

export interface TurnstileResult {
  token: string;
  method: "cfsolve";
  elapsedTime: number;
}

export interface CookieInfo {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface CfClearanceOptions {
  url: string;
  timeoutMs?: number;
  proxy?: string;
  signal?: AbortSignal;
}

export interface CfClearanceResult {
  clearance: CookieInfo;
  cookies: CookieInfo[];
  cookie: string;
  userAgent: string;
  headers: { "User-Agent": string; "Accept-Language": string };
  elapsed: number;
  warning: string;
  proxy?: string;
}

export interface SolverApi {
  turnstile(options: TurnstileOptions): Promise<TurnstileResult>;
  cfClearance(options: CfClearanceOptions): Promise<CfClearanceResult>;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new SolverError(`${field} 必须是非空字符串`);
  return value.trim();
}

function checkedUrl(value: unknown): string {
  const text = requiredText(value, "url");
  let url: URL;
  try { url = new URL(text); } catch { throw new SolverError("url 必须是有效的 HTTP(S) 地址"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new SolverError("url 必须是有效的 HTTP(S) 地址");
  return url.href;
}

function checkedTimeout(value: unknown): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || (value as number) < 100 || (value as number) > 600000) {
    throw new SolverError("timeoutMs 必须是 100–600000 的整数");
  }
  return value as number;
}

function roundElapsed(start: number): number {
  return Math.round(Date.now() - start) / 1000;
}

export class CfsolveSolver implements SolverApi {
  readonly config: SolverConfig;
  private readonly semaphore: Semaphore;
  private readonly runner: CfsolveRunner;
  private readonly fetchImpl: typeof fetch;
  private readonly profileCache = new Map<string, Promise<ProfileInfo>>();
  private runtimePromise: Promise<CfsolveRuntime> | undefined;

  constructor(config: Partial<SolverConfig> = configFromEnv(), runner: CfsolveRunner = runCfsolveProcess, fetchImpl: typeof fetch = fetch) {
    this.config = normalizeConfig(config);
    this.semaphore = new Semaphore(this.config.threads);
    this.runner = runner;
    this.fetchImpl = fetchImpl;
  }

  private runtime(): Promise<CfsolveRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = resolveCfsolveRuntime(this.config, this.fetchImpl);
      void this.runtimePromise.catch(() => { this.runtimePromise = undefined; });
    }
    return this.runtimePromise;
  }

  private profileInfo(path: string): Promise<ProfileInfo> {
    let pending = this.profileCache.get(path);
    if (!pending) {
      pending = readProfileInfo(path);
      this.profileCache.set(path, pending);
      void pending.catch(() => this.profileCache.delete(path));
    }
    return pending;
  }

  private async resolveProxy(proxy: string | undefined): Promise<string | undefined> {
    if (proxy !== undefined && proxy.trim()) return normalizeProxyUrl(proxy);
    return pickProxy(this.config);
  }

  private async invoke(
    base: { operation: "turnstile" | "cfClearance"; url: string; proxy?: string; extraArgs?: string[]; runtime: CfsolveRuntime },
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<{ result: CfsolveRunResult; elapsedTime: number }> {
    const release = await this.semaphore.acquire(options.signal);
    const start = Date.now();
    let directory: string | undefined;
    try {
      throwIfAborted(options.signal);
      directory = await mkdtemp(join(tmpdir(), "magpie-cfsolve-"));
      const args = ["--page", base.url, directory, "--solve", "--fingerprint", base.runtime.profile, ...(base.extraArgs ?? [])];
      if (base.proxy) args.push("--proxy", base.proxy);
      const invocation: CfsolveInvocation = {
        binary: base.runtime.binary, profile: base.runtime.profile, directory, args,
        operation: base.operation, url: base.url, ...(base.proxy ? { proxy: base.proxy } : {}),
      };
      const result = await this.runner(invocation, { timeoutMs: options.timeoutMs, signal: options.signal, debug: this.config.debug });
      return { result, elapsedTime: roundElapsed(start) };
    } finally {
      if (directory) {
        try { await rm(directory, { recursive: true, force: true }); } catch (error) {
          if (this.config.debug) console.warn(`[cfsolve] 清理临时目录失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      release();
    }
  }

  async turnstile(options: TurnstileOptions): Promise<TurnstileResult> {
    if (!options || typeof options !== "object") throw new SolverError("turnstile 选项必须是对象");
    const url = checkedUrl(options.url);
    const sitekey = requiredText(options.sitekey, "sitekey");
    const limit = checkedTimeout(options.timeoutMs);
    const proxy = await this.resolveProxy(options.proxy);
    throwIfAborted(options.signal);
    const runtime = await this.runtime();
    throwIfAborted(options.signal);
    const extraArgs = ["--sitekey", sitekey, "--blank-page"];
    if (options.action !== undefined) extraArgs.push("--action", String(options.action));
    if (options.cdata !== undefined) extraArgs.push("--cdata", String(options.cdata));
    const { result, elapsedTime } = await this.invoke({ operation: "turnstile", url, proxy, extraArgs, runtime }, { timeoutMs: limit, signal: options.signal });
    const token = result.stdout.trim();
    if (!token) throw new SolverError("cfsolve 未返回 Turnstile token");
    if (token.startsWith("cf_clearance=")) throw new SolverError("cfsolve 返回了 cf_clearance 而非 Turnstile token");
    return { token, method: "cfsolve", elapsedTime };
  }

  async cfClearance(options: CfClearanceOptions): Promise<CfClearanceResult> {
    if (!options || typeof options !== "object") throw new SolverError("cfClearance 选项必须是对象");
    const url = checkedUrl(options.url);
    const limit = checkedTimeout(options.timeoutMs);
    const proxy = await this.resolveProxy(options.proxy);
    throwIfAborted(options.signal);
    const runtime = await this.runtime();
    throwIfAborted(options.signal);
    const info = await this.profileInfo(runtime.profile);
    const { result, elapsedTime } = await this.invoke({ operation: "cfClearance", url, proxy, runtime }, { timeoutMs: limit, signal: options.signal });
    const line = result.stdout.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.startsWith("cf_clearance="));
    const value = line?.slice("cf_clearance=".length).trim();
    if (!value) throw new SolverError("cfsolve 未返回 cf_clearance");
    const clearance: CookieInfo = { name: "cf_clearance", value, domain: new URL(url).hostname, path: "/", secure: true };
    return {
      clearance,
      cookies: [clearance],
      cookie: `cf_clearance=${value}`,
      userAgent: info.userAgent,
      headers: { "User-Agent": info.userAgent, "Accept-Language": info.acceptLanguage },
      elapsed: elapsedTime,
      warning: REPLAY_WARNING,
      ...(proxy ? { proxy } : {}),
    };
  }
}

let sharedSolver: CfsolveSolver | undefined;

function defaultSolver(): CfsolveSolver {
  sharedSolver ??= new CfsolveSolver();
  return sharedSolver;
}

// Each check-in execution receives a frozen facade whose calls abort with the
// check-in deadline, terminating any running cfsolve process.
export function solverFor(signal: AbortSignal): SolverApi {
  const combine = (own?: AbortSignal) => own ? AbortSignal.any([signal, own]) : signal;
  return Object.freeze({
    turnstile: (options: TurnstileOptions) => defaultSolver().turnstile({ ...options, signal: combine(options.signal) }),
    cfClearance: (options: CfClearanceOptions) => defaultSolver().cfClearance({ ...options, signal: combine(options.signal) }),
  });
}
