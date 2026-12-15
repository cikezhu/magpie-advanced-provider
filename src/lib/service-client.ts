import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { serviceDirectory, unavailableMessage, type ProviderDescriptor, type ServiceClient } from "./service-contract.ts";
import { ensurePrivateDirectory } from "./private-files.ts";
import { SessionLocks } from "./session-store.ts";

interface Connection { port: number; token: string }
const pending = new Map<string, Promise<ServiceClient>>();
const entry = fileURLToPath(new URL("../service.ts", import.meta.url));

// WMI owns the resulting process, so closing a Magpie Windows job cannot kill
// it. Keep paths in environment fields, never interpolate them into code.
const windowsLaunch = `
$ErrorActionPreference = 'Stop'
$executable = $env:ADVANCED_PROVIDER_EXEC
$entry = $env:ADVANCED_PROVIDER_ENTRY
$port = $env:ADVANCED_PROVIDER_PORT
$executable = (Get-Command -Name $executable -CommandType Application -ErrorAction Stop).Source
Remove-Item Env:ADVANCED_PROVIDER_EXEC, Env:ADVANCED_PROVIDER_ENTRY, Env:ADVANCED_PROVIDER_PORT
$vars = [string[]](Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value })
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0;EnvironmentVariables=$vars}
$line = '"' + $executable + '" "' + $entry + '" --port=' + $port
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$line;ProcessStartupInformation=$startup}
if ($result.ReturnValue -ne 0) { exit 1 }
`;

// node:http has no system-proxy discovery and never follows redirects.
async function localFetch(input: Request): Promise<Response> {
  const url = new URL(input.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) throw new Error(unavailableMessage);
  const result = Promise.withResolvers<Response>();
  const req = httpRequest(url, { method: input.method, headers: Object.fromEntries(input.headers), signal: input.signal }, incoming => {
    const headers = new Headers();
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
    const empty = input.method === "HEAD" || [204, 205, 304].includes(incoming.statusCode!);
    if (empty) incoming.resume();
    result.resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, {
      status: incoming.statusCode, statusText: incoming.statusMessage, headers,
    }));
  });
  req.once("error", result.reject);
  if (input.body) void pipeline(Readable.fromWeb(input.body as NodeReadableStream), req).catch(result.reject);
  else req.end();
  return result.promise;
}

async function controlRequest(port: number, path: string, token?: string) {
  return localFetch(new Request(`http://127.0.0.1:${port}${path}`, {
    headers: token ? { "x-service-token": token } : {}, signal: AbortSignal.timeout(1000),
  }));
}

async function connection(): Promise<Connection | undefined> {
  let text: string;
  try { text = await readFile(resolve(serviceDirectory(), "service.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new Error("服务连接文件读取失败"); }
  let value: Connection;
  try { value = JSON.parse(text); } catch { throw new Error("服务连接信息无效"); }
  if (!value || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) throw new Error("服务连接信息无效");
  return value;
}

async function health(port: number): Promise<"ready" | "starting" | "refused"> {
  let response: Response;
  try { response = await controlRequest(port, "/internal/health"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return "refused";
    throw new Error("服务健康检查失败或超时");
  }
  if (response.status === 503) { await response.body?.cancel(); return "starting"; }
  if (!response.ok) { await response.body?.cancel(); throw new Error("端口被其他程序占用"); }
  let identity: { service?: string; version?: number };
  try { identity = await response.json(); } catch { throw new Error("端口被其他程序占用"); }
  if (identity.service !== "advanced-provider") throw new Error("端口被其他程序占用");
  if (identity.version !== 1) throw new Error("高级供应商服务版本不匹配，请重启服务");
  return "ready";
}

async function connectExisting(config: Connection): Promise<ServiceClient> {
  const response = await controlRequest(config.port, "/internal/manifest", config.token);
  if (!response.ok) { await response.body?.cancel(); throw new Error("服务令牌无效或版本不匹配，请重启服务"); }
  const manifest = await response.json() as { revision: string; slots: (ProviderDescriptor | null)[] };
  if (typeof manifest.revision !== "string" || !Array.isArray(manifest.slots)) throw new Error("服务清单无效");
  const origin = `http://127.0.0.1:${config.port}`;
  return {
    origin, manifest,
    async request(input: Request) {
      if (new URL(input.url).origin !== origin) throw new Error(unavailableMessage);
      const headers = new Headers(input.headers);
      headers.set("x-service-token", config.token);
      headers.set("x-service-revision", manifest.revision);
      try { return await localFetch(new Request(input, { headers })); }
      catch { throw new Error(unavailableMessage); }
    },
  };
}

export async function connectService(port: number): Promise<ServiceClient> {
  const key = `${serviceDirectory()}\0${port}`;
  const old = pending.get(key);
  if (old) return old;
  const operation = (async () => {
    await ensurePrivateDirectory(serviceDirectory());
    return new SessionLocks(serviceDirectory()).run("provider-startup", AbortSignal.timeout(20_000), async () => {
      const target = await health(port);
      const config = await connection();
      if (config && config.port !== port) {
        const other = await health(config.port);
        if (other !== "refused") throw new Error("服务已在其他端口运行，请统一 pagePort");
      }
      if (target === "ready" && config?.port === port) return connectExisting(config);
      let spawnError = false;
      if (target === "refused") {
        const env = { ...process.env };
        for (const name of Object.keys(env)) if (/^MAGPIE_/i.test(name) || /^(?:NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE|BUN_INTERNAL_IPC_FD|VSCODE_IPC_HOOK)$/i.test(name)) delete env[name];
        const executable = globalThis.Bun ? process.execPath : "bun";
        const windows = process.platform === "win32";
        const child = spawn(windows ? "powershell.exe" : executable,
          windows ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsLaunch, "utf16le").toString("base64")]
            : [entry, `--port=${port}`], {
            detached: !windows, windowsHide: true, stdio: "ignore",
            env: windows ? { ...env, ADVANCED_PROVIDER_EXEC: executable, ADVANCED_PROVIDER_ENTRY: entry, ADVANCED_PROVIDER_PORT: String(port) } : env,
          });
        child.on("error", () => { spawnError = true; });
        child.on("exit", code => { if (code !== 0) spawnError = true; });
        child.unref();
      }
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !spawnError) {
        const published = await connection();
        if (published) {
          if (published.port !== port) {
            if (await health(published.port) !== "refused") throw new Error("服务已在其他端口运行，请统一 pagePort");
          } else if (await health(port) === "ready") return connectExisting(published);
        }
        await delay(100);
      }
      throw new Error("高级供应商服务启动失败，请手动运行 npm run service 检查配置和端口");
    });
  })();
  pending.set(key, operation);
  try { return await operation; } finally { if (pending.get(key) === operation) pending.delete(key); }
}
