import { Agent as HttpAgent, request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import UserAgent, { type Filter } from "user-agents";
import { proxyFor } from "./upstream-websocket.ts";

const WAF_BROWSER_FILTER: Filter = [
  { deviceCategory: "desktop", platform: "Win32" },
  /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/,
];

let wafBrowserAgents: UserAgent | undefined;

export function createWafBrowserUserAgent() {
  wafBrowserAgents ??= new UserAgent(WAF_BROWSER_FILTER);
  return wafBrowserAgents.random().toString();
}

export function wafBrowserChromeVersion(userAgent: string) {
  return /(?:Chrome|Chromium)\/(\d+(?:\.\d+){0,3})/.exec(userAgent)?.[1] ?? "159.0.0.0";
}

export function wafBrowserChromeMajor(userAgent: string) {
  return wafBrowserChromeVersion(userAgent).split(".")[0];
}

export const WAF_BROWSER_UA = createWafBrowserUserAgent();

export interface WafHttpResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: Buffer;
  url: string;
}

export interface WafHttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array | null;
  proxy?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRedirects?: number;
  env?: Record<string, string | undefined>;
  rejectUnauthorized?: boolean;
}

export type WafHttpRequest = (url: string, options?: WafHttpRequestOptions) => Promise<WafHttpResponse>;

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

function envValue(env: Record<string, string | undefined>, name: string) {
  return env[name] ?? env[name.toLowerCase()];
}

function resolveProxy(target: URL, explicit: string | null | undefined, env: Record<string, string | undefined>) {
  if (explicit === null) return undefined;
  if (explicit !== undefined) {
    const raw = explicit.trim();
    if (!raw) return undefined;
    const proxy = new URL(raw.includes("://") ? raw : "http://" + raw);
    if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new Error("WAF 验证不支持该代理协议");
    return proxy;
  }
  try {
    const configured = proxyFor(target, env);
    if (configured) return configured;
  } catch {
    throw new Error("WAF 验证不支持该代理协议");
  }
  const all = envValue(env, "ALL_PROXY");
  if (!all) return undefined;
  try {
    return proxyFor(target, { HTTPS_PROXY: all, HTTP_PROXY: all, NO_PROXY: envValue(env, "NO_PROXY") });
  } catch {
    throw new Error("WAF 验证不支持该代理协议");
  }
}

function proxyAuthorization(proxy: URL) {
  if (!proxy.username && !proxy.password) return undefined;
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

function hasHeader(headers: Record<string, string>, name: string) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function requestHeaders(options: WafHttpRequestOptions, body: Buffer | undefined) {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) headers[key] = value;
  if (!hasHeader(headers, "accept")) headers.Accept = "*/*";
  if (!hasHeader(headers, "accept-encoding")) headers["Accept-Encoding"] = "identity";
  if (!hasHeader(headers, "user-agent")) headers["User-Agent"] = createWafBrowserUserAgent();
  if (!isBun && !hasHeader(headers, "connection")) headers.Connection = "close";
  if (body && body.length && !hasHeader(headers, "content-length")) headers["Content-Length"] = String(body.length);
  return headers;
}

function decompress(body: Buffer, encoding: string | null): Buffer {
  if (!encoding) return body;
  const encodings = encoding.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean).reverse();
  let output = body;
  for (const item of encodings) {
    if (item === "identity" || item === "none") continue;
    if (item === "gzip" || item === "x-gzip") output = gunzipSync(output);
    else if (item === "br") output = brotliDecompressSync(output);
    else if (item === "deflate") {
      try {
        output = inflateSync(output);
      } catch {
        output = inflateRawSync(output);
      }
    } else return output;
  }
  return output;
}

function abortReason(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new Error("WAF 请求已取消");
}

function collectNodeResponse(request: ClientRequest, url: string, signal: AbortSignal, release: () => void): Promise<WafHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      release();
      reject(error);
    };
    const onAbort = () => {
      const reason = abortReason(signal);
      request.destroy(reason);
      fail(reason);
    };
    request.once("error", fail);
    request.once("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", fail);
      response.once("aborted", () => fail(new Error("WAF 响应被中断")));
      response.once("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        release();
        const headers = new Headers();
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          headers.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
        }
        let body: Buffer = Buffer.concat(chunks);
        try {
          body = decompress(body, headers.get("content-encoding"));
        } catch (error) {
          reject(error);
          return;
        }
        resolve({ status: response.statusCode ?? 0, statusText: response.statusMessage ?? "", headers, body, url });
      });
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}

async function connectTunnel(proxy: URL, target: URL, signal: AbortSignal, rejectUnauthorized: boolean) {
  const targetPort = target.port || "443";
  const authority = `${target.hostname}:${targetPort}`;
  const headers: Record<string, string> = { Host: authority };
  const authorization = proxyAuthorization(proxy);
  if (authorization) headers["Proxy-Authorization"] = authorization;
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const request = proxy.protocol === "https:"
    ? httpsRequest({ hostname: proxy.hostname, port: proxyPort, method: "CONNECT", path: authority, headers, agent: false, rejectUnauthorized })
    : httpRequest({ hostname: proxy.hostname, port: proxyPort, method: "CONNECT", path: authority, headers, agent: false });
  return new Promise<TLSSocket>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      request.destroy();
      reject(error);
    };
    const onAbort = () => fail(abortReason(signal));
    request.once("error", fail);
    request.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`代理 CONNECT 返回 HTTP ${response.statusCode}`));
        return;
      }
      cleanup();
      const tlsSocket = tlsConnect({ socket, servername: target.hostname, rejectUnauthorized, ALPNProtocols: ["http/1.1"] });
      const onError = (error: Error) => {
        tlsSocket.destroy();
        fail(error);
      };
      tlsSocket.once("error", onError);
      tlsSocket.once("secureConnect", () => {
        tlsSocket.removeListener("error", onError);
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        resolve(tlsSocket);
      });
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    request.end();
  });
}

async function nodeRequestOnce(url: URL, options: WafHttpRequestOptions, signal: AbortSignal): Promise<WafHttpResponse> {
  const method = (options.method ?? "GET").toUpperCase();
  const body = options.body === undefined || options.body === null
    ? undefined
    : typeof options.body === "string" ? Buffer.from(options.body, "utf8") : Buffer.from(options.body);
  const headers = requestHeaders(options, body);
  const rejectUnauthorized = options.rejectUnauthorized ?? true;
  const proxy = resolveProxy(url, options.proxy, options.env ?? process.env);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

  if (proxy && url.protocol === "https:") {
    const tlsSocket = await connectTunnel(proxy, url, signal, rejectUnauthorized);
    const agent = new HttpAgent({ keepAlive: false });
    agent.createConnection = () => tlsSocket;
    const request = httpRequest({
      hostname: url.hostname, port, path: url.pathname + url.search, method, headers, agent,
    });
    const result = collectNodeResponse(request, url.href, signal, () => {
      agent.destroy();
      tlsSocket.destroy();
    });
    if (body?.length) request.end(body);
    else request.end();
    return result;
  }

  if (proxy) {
    const proxyHeaders: Record<string, string> = { ...headers, Host: url.host };
    const authorization = proxyAuthorization(proxy);
    if (authorization) proxyHeaders["Proxy-Authorization"] = authorization;
    const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
    const request = proxy.protocol === "https:"
      ? httpsRequest({ hostname: proxy.hostname, port: proxyPort, method, path: url.href, headers: proxyHeaders, agent: false, rejectUnauthorized })
      : httpRequest({ hostname: proxy.hostname, port: proxyPort, method, path: url.href, headers: proxyHeaders, agent: false });
    const result = collectNodeResponse(request, url.href, signal, () => {});
    if (body?.length) request.end(body);
    else request.end();
    return result;
  }

  const request = url.protocol === "https:"
    ? httpsRequest({ hostname: url.hostname, port, path: url.pathname + url.search, method, headers, agent: false, rejectUnauthorized })
    : httpRequest({ hostname: url.hostname, port, path: url.pathname + url.search, method, headers, agent: false });
  const result = collectNodeResponse(request, url.href, signal, () => {});
  if (body?.length) request.end(body);
  else request.end();
  return result;
}

async function bunRequestOnce(url: URL, options: WafHttpRequestOptions, signal: AbortSignal): Promise<WafHttpResponse> {
  const method = (options.method ?? "GET").toUpperCase();
  const body = options.body === undefined || options.body === null
    ? undefined
    : typeof options.body === "string" ? options.body : Buffer.from(options.body);
  const headers = requestHeaders(options, body === undefined ? undefined : typeof body === "string" ? Buffer.from(body) : body);
  const proxy = resolveProxy(url, options.proxy, options.env ?? process.env);
  const init: RequestInit & { proxy?: string } = { method, headers, body, redirect: "follow", signal };
  if (proxy) init.proxy = proxy.href.replace(/\/$/, "");
  const response = await fetch(url.href, init);
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
    body: bytes,
    url: response.url || url.href,
  };
}

async function requestWithRedirects(url: URL, options: WafHttpRequestOptions, signal: AbortSignal, redirects: number): Promise<WafHttpResponse> {
  const response = isBun ? await bunRequestOnce(url, options, signal) : await nodeRequestOnce(url, options, signal);
  const location = response.headers.get("location");
  if (!location || ![301, 302, 303, 307, 308].includes(response.status) || redirects <= 0) return response;
  const next = new URL(location, url);
  const method = (options.method ?? "GET").toUpperCase();
  const switchToGet = response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST");
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    const lower = key.toLowerCase();
    if (switchToGet && ["content-type", "content-length", "content-encoding", "transfer-encoding"].includes(lower)) continue;
    if (next.origin !== url.origin && ["authorization", "cookie", "proxy-authorization"].includes(lower)) continue;
    headers[key] = value;
  }
  return requestWithRedirects(next, {
    ...options,
    method: switchToGet ? "GET" : method,
    body: switchToGet ? undefined : options.body,
    headers,
    maxRedirects: redirects - 1,
  }, signal, redirects - 1);
}

export async function requestWafHttp(url: string, options: WafHttpRequestOptions = {}): Promise<WafHttpResponse> {
  const target = new URL(url);
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("WAF 请求仅支持 HTTP(S)");
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  return requestWithRedirects(target, options, signal, options.maxRedirects ?? 5);
}

export function createWafFetch(options: Omit<WafHttpRequestOptions, "method" | "headers" | "body" | "signal"> = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      if (key !== "host" && key !== "connection" && key !== "content-length") headers[key] = value;
    });
    const result = await requestWafHttp(request.url, { ...options, method: request.method, headers, body, signal: request.signal });
    const response = new Response(result.body.length ? new Uint8Array(result.body) : null, {
      status: result.status, statusText: result.statusText, headers: result.headers,
    });
    Object.defineProperty(response, "url", { value: result.url });
    return response;
  }) as typeof fetch;
}
