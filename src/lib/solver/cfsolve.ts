// cfsolve integration: pure-request Cloudflare solver (Turnstile + challenge pages).
// Downloads and caches the latest release binary and profiles from
// https://github.com/originalFactor/cfsolve/releases/latest.
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { abortReason, SolverError, throwIfAborted } from "./util.ts";

export const CFSOLVE_RELEASE_LATEST = "https://github.com/originalFactor/cfsolve/releases/latest";
export const CFSOLVE_RELEASE_DOWNLOAD = "https://github.com/originalFactor/cfsolve/releases/download";
export const CFSOLVE_BINARY_NAME = process.platform === "win32" ? "challenge.exe" : "challenge";
export const CFSOLVE_PROFILE_RELATIVE = join("profiles", "safari-26-ios.json");
export const DEFAULT_CACHE_DIR = join(homedir(), ".magpie-autocompact", "cfsolve");
export const DEFAULT_PROXY_FILE = fileURLToPath(new URL("../../../proxies.txt", import.meta.url));

export interface SolverConfig {
  binary?: string;
  profile?: string;
  cacheDir: string;
  releaseTag?: string;
  threads: number;
  useProxy: boolean;
  proxyFile: string;
  debug: boolean;
}

export function normalizeConfig(input: Partial<SolverConfig> = {}): SolverConfig {
  const threads = input.threads ?? 4;
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > 16) {
    throw new SolverError("threads 必须是 1–16 的整数");
  }
  const binary = input.binary?.trim() || undefined;
  const profile = input.profile?.trim() || undefined;
  const cacheDir = input.cacheDir?.trim() || DEFAULT_CACHE_DIR;
  const releaseTag = input.releaseTag?.trim() || undefined;
  const proxyFile = input.proxyFile?.trim() || DEFAULT_PROXY_FILE;
  return {
    cacheDir,
    threads,
    useProxy: input.useProxy ?? false,
    proxyFile,
    debug: input.debug ?? false,
    ...(binary ? { binary } : {}),
    ...(profile ? { profile } : {}),
    ...(releaseTag ? { releaseTag } : {}),
  };
}

function enabled(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SolverConfig {
  const threadsText = env.CFSOLVE_THREADS?.trim();
  const threads = threadsText ? Number(threadsText) : undefined;
  return normalizeConfig({
    binary: env.CFSOLVE_BIN,
    profile: env.CFSOLVE_PROFILE,
    cacheDir: env.CFSOLVE_CACHE_DIR,
    releaseTag: env.CFSOLVE_TAG,
    threads: threads !== undefined && Number.isSafeInteger(threads) ? threads : undefined,
    useProxy: enabled(env.CFSOLVE_PROXY),
    proxyFile: env.CFSOLVE_PROXY_FILE,
    debug: enabled(env.CFSOLVE_DEBUG),
  });
}

export function normalizeProxyUrl(proxy: string): string {
  const raw = proxy.trim();
  if (!raw) throw new SolverError("代理地址无效");
  let normalized = raw;
  if (!raw.includes("://")) {
    const parts = raw.split(":");
    normalized = parts.length === 4 && parts.every(Boolean)
      ? `http://${encodeURIComponent(parts[2])}:${encodeURIComponent(parts[3])}@${parts[0]}:${parts[1]}`
      : `http://${raw}`;
  }
  let url: URL;
  try { url = new URL(normalized); } catch { throw new SolverError("代理地址无效"); }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol)) {
    throw new SolverError("代理协议必须是 http、https、socks5 或 socks5h");
  }
  return normalized;
}

export async function pickProxy(config: Pick<SolverConfig, "useProxy" | "proxyFile" | "debug">): Promise<string | undefined> {
  if (!config.useProxy) return undefined;
  try {
    const lines = (await readFile(config.proxyFile, "utf8")).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return undefined;
    return normalizeProxyUrl(lines[Math.floor(Math.random() * lines.length)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (config.debug) console.warn(`[cfsolve] 代理文件不存在：${config.proxyFile}`);
    return undefined;
  }
}

export interface ProfileInfo {
  name: string;
  userAgent: string;
  acceptLanguage: string;
}

function findAcceptLanguage(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== "string") continue;
      const match = /^accept-language\s*:\s*(.+)$/i.exec(item.trim());
      if (match) return match[1].trim();
    }
    for (const item of value) {
      const nested = findAcceptLanguage(item);
      if (nested) return nested;
    }
  } else if (value && typeof value === "object") {
    for (const nested of Object.values(value)) {
      const found = findAcceptLanguage(nested);
      if (found) return found;
    }
  }
  return undefined;
}

export function parseProfileInfo(raw: unknown, source = "fingerprint"): ProfileInfo {
  const transport = raw && typeof raw === "object" && "transport" in raw && raw.transport !== null
    && typeof raw.transport === "object" && !Array.isArray(raw.transport) ? raw.transport : undefined;
  const headers = transport && "headers" in transport && transport.headers !== null
    && typeof transport.headers === "object" && !Array.isArray(transport.headers) ? transport.headers : undefined;
  let userAgent: string | undefined;
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === "user-agent" && typeof value === "string") { userAgent = value; break; }
  }
  if (!userAgent) throw new SolverError(`fingerprint 缺少 User-Agent：${source}`);
  const acceptLanguage = findAcceptLanguage(transport && "requests" in transport ? transport.requests : undefined) ?? "";
  const profile = transport && "profile" in transport ? transport.profile : undefined;
  const name = typeof profile === "string" && profile.trim() ? profile : basename(source, ".json");
  return { name, userAgent, acceptLanguage };
}

export async function readProfileInfo(profilePath: string): Promise<ProfileInfo> {
  let text: string;
  try {
    text = await readFile(profilePath, "utf8");
  } catch (error) {
    throw new SolverError(`无法读取 cfsolve fingerprint（${profilePath}）：${error instanceof Error ? error.message : String(error)}`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    throw new SolverError(`cfsolve fingerprint 不是有效 JSON：${profilePath}`);
  }
  return parseProfileInfo(raw, profilePath);
}

export function cfsolveAssetName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  if (arch !== "x64") throw new SolverError(`cfsolve 发布包不支持 ${platform}/${arch}；请设置 CFSOLVE_BIN`);
  if (platform === "win32") return "cfsolve-windows-x86_64.zip";
  if (platform === "linux") return "cfsolve-linux-x86_64.tar.gz";
  throw new SolverError(`cfsolve 发布包不支持 ${platform}；请设置 CFSOLVE_BIN`);
}

export interface CfsolveRelease {
  tag: string;
  asset: string;
  url: string;
}

export interface ResolveReleaseOptions {
  tag?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
}

export async function resolveCfsolveRelease(options: ResolveReleaseOptions = {}): Promise<CfsolveRelease> {
  const asset = cfsolveAssetName(options.platform, options.arch);
  let tag = options.tag?.trim();
  if (!tag) {
    const fetcher = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetcher(CFSOLVE_RELEASE_LATEST, { method: "HEAD", redirect: "manual" });
    } catch (error) {
      throw new SolverError(`无法获取 cfsolve 最新版本：${error instanceof Error ? error.message : String(error)}`);
    }
    const location = response.headers.get("location") ?? "";
    const match = /\/releases\/tag\/([^/?#]+)/.exec(location);
    if (!match) throw new SolverError(`无法解析 cfsolve 最新版本（HTTP ${response.status}）`);
    tag = decodeURIComponent(match[1]);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) throw new SolverError(`cfsolve 版本号无效：${tag}`);
  return { tag, asset, url: `${CFSOLVE_RELEASE_DOWNLOAD}/${encodeURIComponent(tag)}/${asset}` };
}

function extractPath(destination: string, name: string): string {
  const target = resolve(destination, name);
  if (target !== destination && !target.startsWith(destination + sep)) {
    throw new SolverError(`cfsolve 发布包包含越界路径：${name}`);
  }
  return target;
}

async function extractZip(archivePath: string, destination: string): Promise<void> {
  const buffer = await readFile(archivePath);
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 22 - 0xffff); index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new SolverError("cfsolve 发布包不是有效的 ZIP 文件");
  const entries = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < entries; index++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new SolverError("cfsolve 发布包 ZIP 目录损坏");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength).replace(/\\/g, "/");
    offset += 46 + nameLength + extraLength + commentLength;
    const target = extractPath(destination, name);
    if (name.endsWith("/")) {
      await mkdir(target, { recursive: true });
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = compressed;
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new SolverError(`cfsolve 发布包使用了不支持的 ZIP 压缩方式：${method}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
}

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = appendOutput(stderr, chunk); });
    child.on("error", (error) => rejectDone(new SolverError(`解压 cfsolve 失败：${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolveDone();
      else rejectDone(new SolverError(`解压 cfsolve 失败：${stderr.trim().slice(-1000) || `退出码 ${code}`}`));
    });
  });
}

async function extractReleaseArchive(archivePath: string, asset: string, destination: string): Promise<void> {
  if (asset.endsWith(".zip")) {
    await extractZip(archivePath, destination);
    return;
  }
  await mkdir(destination, { recursive: true });
  await runCommand("tar", ["-xzf", archivePath, "-C", destination]);
}

export interface CfsolveRuntime {
  binary: string;
  profile: string;
}

function runtimeFromDir(directory: string): CfsolveRuntime {
  return { binary: join(directory, CFSOLVE_BINARY_NAME), profile: join(directory, CFSOLVE_PROFILE_RELATIVE) };
}

async function hasInstall(directory: string): Promise<boolean> {
  const runtime = runtimeFromDir(directory);
  try {
    await access(runtime.binary);
    await access(runtime.profile);
    return true;
  } catch {
    return false;
  }
}

const validTag = /^[A-Za-z0-9._-]+$/;

async function readCurrentTag(cacheDir: string): Promise<string | undefined> {
  try {
    const state = JSON.parse(await readFile(join(cacheDir, "current.json"), "utf8")) as { tag?: unknown };
    return typeof state.tag === "string" && validTag.test(state.tag) ? state.tag : undefined;
  } catch {
    return undefined;
  }
}

async function writeCurrentTag(cacheDir: string, tag: string): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  const statePath = join(cacheDir, "current.json");
  const tempPath = join(cacheDir, `.current-${process.pid}-${Date.now()}.json`);
  await writeFile(tempPath, JSON.stringify({ tag }));
  try { await rename(tempPath, statePath); } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function ensureCfsolveCache(config: SolverConfig, fetchImpl: typeof fetch): Promise<CfsolveRuntime> {
  const cachedTag = config.releaseTag ?? await readCurrentTag(config.cacheDir);
  if (cachedTag && validTag.test(cachedTag)) {
    const directory = join(config.cacheDir, "releases", cachedTag);
    if (await hasInstall(directory)) return runtimeFromDir(directory);
  }
  const release = await resolveCfsolveRelease({ tag: config.releaseTag, fetchImpl });
  const targetDir = join(config.cacheDir, "releases", release.tag);
  if (await hasInstall(targetDir)) {
    await writeCurrentTag(config.cacheDir, release.tag);
    return runtimeFromDir(targetDir);
  }
  await mkdir(join(config.cacheDir, "releases"), { recursive: true });
  const tempDir = await mkdtemp(join(config.cacheDir, ".tmp-"));
  try {
    const archivePath = join(tempDir, release.asset);
    if (config.debug) console.warn(`[cfsolve] 下载 ${release.tag} ${release.asset}：${release.url}`);
    let response: Response;
    try {
      response = await fetchImpl(release.url, { redirect: "follow" });
    } catch (error) {
      throw new SolverError(`下载 cfsolve 失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new SolverError(`下载 cfsolve 失败（HTTP ${response.status}）：${release.url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new SolverError(`下载 cfsolve 失败（空文件）：${release.url}`);
    await writeFile(archivePath, bytes);
    const unpackDir = join(tempDir, "unpacked");
    await mkdir(unpackDir, { recursive: true });
    await extractReleaseArchive(archivePath, release.asset, unpackDir);
    if (!(await hasInstall(unpackDir))) {
      throw new SolverError("cfsolve 发布包缺少 challenge 二进制或 profiles/safari-26-ios.json");
    }
    try {
      await rm(targetDir, { recursive: true, force: true });
      await rename(unpackDir, targetDir);
    } catch (error) {
      if (!(await hasInstall(targetDir))) throw error;
    }
    await writeCurrentTag(config.cacheDir, release.tag);
    return runtimeFromDir(targetDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function resolveCfsolveRuntime(config: SolverConfig, fetchImpl: typeof fetch = fetch): Promise<CfsolveRuntime> {
  if (config.binary && config.profile) return { binary: config.binary, profile: config.profile };
  const cached = await ensureCfsolveCache(config, fetchImpl);
  return { binary: config.binary ?? cached.binary, profile: config.profile ?? cached.profile };
}

export interface CfsolveInvocation {
  binary: string;
  profile: string;
  directory: string;
  args: string[];
  operation: "turnstile" | "cfClearance";
  url: string;
  proxy?: string;
}

export interface CfsolveRunResult {
  stdout: string;
  stderr: string;
}

export interface CfsolveRunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  debug?: boolean;
}

export type CfsolveRunner = (invocation: CfsolveInvocation, options: CfsolveRunOptions) => Promise<CfsolveRunResult>;

const OUTPUT_LIMIT = 65536;

function appendOutput(current: string, chunk: Buffer): string {
  const next = current + chunk.toString("utf8");
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

export function runCfsolveProcess(invocation: CfsolveInvocation, options: CfsolveRunOptions): Promise<CfsolveRunResult> {
  throwIfAborted(options.signal);
  if (options.debug) {
    console.warn(`[cfsolve] ${invocation.operation} ${invocation.url}${invocation.proxy ? ` proxy=${invocation.proxy}` : ""}`);
  }
  return new Promise((resolveResult, rejectResult) => {
    let child: ChildProcess;
    try {
      child = spawn(invocation.binary, invocation.args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      rejectResult(new SolverError(`无法启动 cfsolve（${invocation.binary}）：${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeoutError: SolverError | undefined;
    let abortError: unknown;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    };
    const killChild = () => {
      try { child.kill(); } catch { /* Process already exited. */ }
    };
    const onAbort = () => {
      if (settled) return;
      abortError = abortReason(options.signal!);
      killChild();
    };
    timer = setTimeout(() => {
      if (settled) return;
      timeoutError = new SolverError(`验证码求解超时（${options.timeoutMs}ms）`, "SolverTimeoutError");
      killChild();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => { stdout = appendOutput(stdout, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = appendOutput(stderr, chunk); });
    child.on("error", (error) => {
      const hint = (error as NodeJS.ErrnoException).code === "ENOENT" ? "；请设置 CFSOLVE_BIN 或使用对应平台构建的二进制" : "";
      finish(() => rejectResult(new SolverError(`无法启动 cfsolve（${invocation.binary}）：${error.message}${hint}`)));
    });
    child.on("close", (code, signalName) => {
      if (options.debug) console.warn(`[cfsolve] exit code=${code ?? signalName}`);
      if (timeoutError) return finish(() => rejectResult(timeoutError));
      if (abortError !== undefined) return finish(() => rejectResult(abortError));
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).slice(-8).join("\n") || `cfsolve 退出码 ${code ?? signalName}`;
        return finish(() => rejectResult(new SolverError(`cfsolve 求解失败：${detail.slice(0, 2000)}`)));
      }
      finish(() => resolveResult({ stdout, stderr }));
    });
  });
}
