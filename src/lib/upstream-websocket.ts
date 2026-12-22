// Upstream Responses WebSocket transport for `POST …/responses`. Each
// request sends one `response.create` frame and reads events until a terminal
// one. Connections are pooled per credential/session lane so follow-up turns
// reuse the connection that holds the upstream's connection-local state.
//
// Failure contract with the caller (session-transport + upstream-fallback):
// - `WebSocketUnavailableError`: nothing reached the upstream model (handshake,
//   proxy, TLS, or the socket closed before the first event). The caller sends
//   the same request over HTTP.
// - An `error` event before any response event becomes a non-2xx Response, so
//   upstream-fallback applies its usual in-place retry and key rotation.
// - A disconnect after the first event is an ordinary transport error.
import { randomBytes } from "node:crypto";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { UpstreamInit } from "./upstream-fallback.ts";
import { acceptKey, closeFrame, createFrameDecoder, encodeFrame, pongFrame } from "./websocket-frames.ts";

const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled"]);
const HANDSHAKE_TIMEOUT_MS = 30_000;
const IDLE_MS = 5 * 60_000;
// Upstreams cap a WebSocket connection at 60 minutes.
const MAX_AGE_MS = 55 * 60_000;
const COOLDOWN_MS = 60_000;
// Handshake headers that select a distinct upstream identity or session. Other
// per-request headers do not prevent reuse of a pooled connection.
const LANE_HEADERS = ["authorization", "api-key", "x-api-key", "openai-organization", "openai-project", "openai-beta",
  "chatgpt-account-id", "session-id", "session_id"];
const DROPPED_HEADERS = ["content-type", "accept", "content-length"];

export class WebSocketUnavailableError extends Error {
  // Set while a lane is cooling down after a handshake failure: the caller
  // uses HTTP without recording another failure.
  readonly silent: boolean;
  constructor(message: string, options: { cause?: unknown; silent?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.name = "WebSocketUnavailableError";
    this.silent = options.silent === true;
  }
}

export interface Connection {
  readonly open: boolean;
  readonly createdAt: number;
  listener?: { message(text: string): void; closed(): void };
  send(text: string): boolean;
  close(code?: number): void;
}

export interface SocketOptions { signal?: AbortSignal; rejectUnauthorized?: boolean; timeoutMs: number }

export interface UpstreamWebSocketDependencies {
  openSocket?: (url: string, headers: Headers, options: SocketOptions) => Promise<Connection>;
  handshakeTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface UpstreamWebSocket {
  fetch(url: string | URL, init: UpstreamInit): Promise<Response>;
  close(): Promise<void>;
}

function envValue(env: Record<string, string | undefined>, name: string) {
  return env[name] ?? env[name.toLowerCase()];
}

// Matches Bun's fetch: HTTPS_PROXY for TLS targets, HTTP_PROXY otherwise, with
// NO_PROXY host suffixes ("*" disables proxying).
export function proxyFor(target: URL, env: Record<string, string | undefined>): URL | undefined {
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const raw = secure ? envValue(env, "HTTPS_PROXY") ?? envValue(env, "HTTP_PROXY") : envValue(env, "HTTP_PROXY");
  if (!raw) return undefined;
  const port = target.port || (secure ? "443" : "80");
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  for (const entry of (envValue(env, "NO_PROXY") ?? "").split(/[\s,]+/).filter(Boolean)) {
    if (entry === "*") return undefined;
    const [name, entryPort] = entry.toLowerCase().replace(/^\*?\./, ".").split(/:(?=\d+$)/);
    if (entryPort && entryPort !== port) continue;
    const bare = name.replace(/^\./, "");
    if (host === bare || host.endsWith("." + bare)) return undefined;
  }
  const proxy = new URL(raw.includes("://") ? raw : "http://" + raw);
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new WebSocketUnavailableError(`WebSocket 不支持 ${proxy.protocol} 代理`);
  return proxy;
}

// Reads one HTTP/1.1 response head from `socket`; returns the remaining bytes.
function readHead(socket: Socket, signal: AbortSignal): Promise<{ status: number; headers: Map<string, string>; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const done = () => { socket.off("data", onData); socket.off("error", onError); socket.off("close", onClose); signal.removeEventListener("abort", onAbort); };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffer.length > 64 * 1024) { done(); reject(new Error("handshake response head too large")); }
        return;
      }
      done();
      socket.pause();
      const [statusLine, ...lines] = buffer.subarray(0, end).toString("latin1").split("\r\n");
      const headers = new Map<string, string>();
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      resolve({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0), headers, rest: buffer.subarray(end + 4) });
    };
    const onError = (error: Error) => { done(); reject(error); };
    const onClose = () => { done(); reject(new Error("connection closed during handshake")); };
    const onAbort = () => { done(); reject(signal.reason); };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function connected(socket: Socket, event: "connect" | "secureConnect", signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = () => { socket.off(event, onConnect); socket.off("error", onError); signal.removeEventListener("abort", onAbort); };
    const onConnect = () => { done(); resolve(); };
    const onError = (error: Error) => { done(); reject(error); };
    const onAbort = () => { done(); reject(signal.reason); };
    socket.once(event, onConnect);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// RFC 6455 client over node:net/node:tls with an optional HTTP CONNECT proxy.
// The handshake carries the account credential; follows up to 10 301/302/307/308
// redirects and drops credentials when the origin changes.
export async function openRawSocket(url: string, headers: Headers, options: SocketOptions,
  env: Record<string, string | undefined> = process.env, redirects = 0): Promise<Connection> {
  const target = new URL(url);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const port = Number(target.port || (secure ? 443 : 80));
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const proxy = proxyFor(target, env);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const sockets: Socket[] = [];
  const track = <T extends Socket>(socket: T) => { sockets.push(socket); return socket; };
  try {
    let socket: Socket;
    const tlsOptions = { servername: isIP(host) ? undefined : host, rejectUnauthorized: options.rejectUnauthorized !== false, ALPNProtocols: ["http/1.1"] };
    if (proxy) {
      const proxySecure = proxy.protocol === "https:";
      const proxyPort = Number(proxy.port || (proxySecure ? 443 : 80));
      const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
      const tunnel = track(proxySecure
        ? tlsConnect({ host: proxyHost, port: proxyPort, servername: isIP(proxyHost) ? undefined : proxyHost })
        : netConnect({ host: proxyHost, port: proxyPort }));
      await connected(tunnel, proxySecure ? "secureConnect" : "connect", signal);
      const authority = `${target.hostname}:${port}`;
      const auth = proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n` : "";
      tunnel.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
      const reply = await readHead(tunnel, signal);
      if (reply.status !== 200) throw new Error(`proxy CONNECT returned ${reply.status}`);
      tunnel.resume();
      socket = tunnel;
      if (secure) {
        socket = track(tlsConnect({ socket: tunnel, ...tlsOptions }));
        await connected(socket, "secureConnect", signal);
      }
    } else if (secure) {
      socket = track(tlsConnect({ host, port, ...tlsOptions }));
      await connected(socket, "secureConnect", signal);
    } else {
      socket = track(netConnect({ host, port }));
      await connected(socket, "connect", signal);
    }
    const key = randomBytes(16).toString("base64");
    let head = `GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\n`;
    for (const [name, value] of headers) {
      if (!DROPPED_HEADERS.includes(name) && !/[\r\n]/.test(value)) head += `${name}: ${value}\r\n`;
    }
    head += `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    socket.write(head);
    const reply = await readHead(socket, signal);
    const location = reply.headers.get("location");
    if ([301, 302, 307, 308].includes(reply.status) && location) {
      for (const item of sockets) item.destroy();
      if (redirects >= 10) throw new Error("too many WebSocket redirects");
      const redirected = new URL(location, target);
      if (!["http:", "https:", "ws:", "wss:"].includes(redirected.protocol)) throw new Error(`unsupported WebSocket redirect protocol ${redirected.protocol}`);
      const nextHeaders = new Headers(headers);
      if (redirected.host !== target.host || redirected.protocol !== target.protocol) {
        for (const name of ["authorization", "api-key", "x-api-key"]) nextHeaders.delete(name);
      }
      return await openRawSocket(redirected.toString(), nextHeaders, options, env, redirects + 1);
    }
    if (reply.status !== 101 || reply.headers.get("sec-websocket-accept") !== acceptKey(key)) {
      throw new Error(`unexpected handshake response ${reply.status}`);
    }
    return wrapSocket(socket, reply.rest);
  } catch (error) {
    for (const item of sockets) item.destroy();
    if (options.signal?.aborted) throw options.signal.reason;
    if (error instanceof WebSocketUnavailableError) throw error;
    const detail = timeout.aborted ? `timed out after ${options.timeoutMs}ms` : error instanceof Error ? error.message : String(error);
    throw new WebSocketUnavailableError(`WebSocket handshake failed: ${detail}`, { cause: error });
  }
}

function wrapSocket(socket: Socket, initial: Buffer): Connection {
  const decoder = createFrameDecoder();
  let open = true;
  const write = (bytes: Uint8Array) => { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(bytes)); };
  const closed = () => {
    if (!open) return;
    open = false;
    socket.destroy();
    connection.listener?.closed();
  };
  const receive = (chunk: Uint8Array) => {
    let frames;
    try { frames = decoder.push(chunk); } catch { closed(); return; }
    for (const frame of frames) {
      if (frame.opcode === 0x1) connection.listener?.message(frame.text);
      else if (frame.opcode === 0x9) write(pongFrame(frame.payload, true));
      else if (frame.opcode === 0x8) {
        if (!socket.writableEnded) socket.end(Buffer.from(closeFrame(1000, "", true)));
        closed();
        return;
      }
    }
  };
  socket.setNoDelay(true);
  socket.setTimeout(0);
  socket.on("data", receive);
  socket.on("error", closed);
  socket.once("close", closed);
  const connection: Connection = {
    get open() { return open && !socket.destroyed && !socket.writableEnded; },
    createdAt: Date.now(),
    send(text) {
      if (!connection.open) return false;
      socket.write(Buffer.from(encodeFrame(text, true)));
      return true;
    },
    close(code = 1000) {
      if (!open) return;
      open = false;
      const listener = connection.listener;
      connection.listener = undefined;
      listener?.closed();
      // The close frame is flushed before the socket goes away; there is no
      // need to wait for the peer's echo.
      if (!socket.destroyed && !socket.writableEnded) socket.end(Buffer.from(closeFrame(code, "", true)), () => socket.destroy());
      else socket.destroy();
    },
  };
  if (initial.length) queueMicrotask(() => receive(initial));
  socket.resume();
  return connection;
}
const ERROR_STATUS: Record<string, number> = {
  rate_limit_exceeded: 429, rate_limit_error: 429, insufficient_quota: 429, too_many_requests: 429,
  server_error: 500, api_error: 500, internal_error: 500, overloaded: 503, overloaded_error: 503, service_unavailable: 503,
  timeout: 504, invalid_api_key: 401, authentication_error: 401, permission_error: 403, permission_denied: 403,
  invalid_request_error: 400, not_found_error: 404,
};

// An `error` event becomes the HTTP response the same failure would produce:
// upstreams put the HTTP status on the event when they know it, otherwise the
// error code/type selects it.
function errorResponse(event: Record<string, unknown>) {
  const error = (event.error && typeof event.error === "object" ? event.error : event) as Record<string, unknown>;
  const declared = typeof event.status === "number" ? event.status : typeof event.status_code === "number" ? event.status_code : undefined;
  const status = declared && declared >= 400 && declared <= 599 ? declared
    : ERROR_STATUS[String(error.code)] ?? ERROR_STATUS[String(error.type)] ?? 500;
  const headers = new Headers({ "content-type": "application/json" });
  const eventHeaders = event.headers && typeof event.headers === "object" ? event.headers as Record<string, unknown> : {};
  for (const [name, value] of Object.entries(eventHeaders)) {
    if (/^(retry-after|retry-after-ms|x-request-id)$/i.test(name) && (typeof value === "string" || typeof value === "number")) headers.set(name, String(value));
  }
  return new Response(JSON.stringify({ error }), { status, headers });
}

function errorCode(event: Record<string, unknown>) {
  const error = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : event;
  return typeof error.code === "string" ? error.code : undefined;
}

type Exchange = Response | "stale";

// Sends one `response.create` and settles with the first meaningful result:
// "stale" when the socket closed before any event (nothing ran upstream).
function exchange(connection: Connection, frame: string, stream: boolean, signal: AbortSignal | undefined,
  release: (connection: Connection) => void): Promise<Exchange> {
  return new Promise<Exchange>((resolve, reject) => {
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let started = false, finished = false;
    const finish = (reuse: boolean) => {
      finished = true;
      connection.listener = undefined;
      signal?.removeEventListener("abort", onAbort);
      if (reuse) release(connection); else connection.close();
    };
    const fail = (error: unknown) => {
      if (controller) { try { controller.error(error); } catch {} }
      else reject(error);
    };
    const onAbort = () => {
      if (finished) return;
      finish(false);
      fail(signal!.reason);
    };
    connection.listener = {
      message(text) {
        if (finished) return;
        if (text === "[DONE]") {
          if (controller) { try { controller.close(); } catch {} finish(true); }
          return;
        }
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          event = parsed as Record<string, unknown>;
        } catch { return; }
        const type = typeof event.type === "string" ? event.type : undefined;
        if (!started) {
          started = true;
          if (type === "error") {
            // The connection reached its lifetime cap: a fresh one can retry.
            if (errorCode(event) === "websocket_connection_limit_reached") { finish(false); resolve("stale"); return; }
            finish(true);
            resolve(errorResponse(event));
            return;
          }
          if (stream) {
            const body = new ReadableStream<Uint8Array>({
              start(sink) { controller = sink; },
              // A cancelled stream leaves the upstream response running.
              cancel() { if (!finished) finish(false); },
            });
            resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }));
          }
        }
        const terminal = type !== undefined && (TERMINAL.has(type) || type === "error");
        if (controller) {
          try { controller.enqueue(encoder.encode(`${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)); } catch {}
          if (terminal) { try { controller.close(); } catch {} finish(true); }
          return;
        }
        if (type === "error") { finish(true); resolve(errorResponse(event)); }
        else if (terminal) {
          finish(true);
          resolve(Response.json(event.response && typeof event.response === "object" ? event.response : {}, { status: 200 }));
        }
      },
      closed() {
        if (finished) return;
        finished = true;
        connection.listener = undefined;
        signal?.removeEventListener("abort", onAbort);
        if (!started) resolve("stale");
        else fail(new Error("WebSocket closed before a terminal event"));
      },
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!connection.send(frame)) connection.listener.closed();
  });
}

export function createUpstreamWebSocket(deps: UpstreamWebSocketDependencies = {}): UpstreamWebSocket {
  const env = deps.env ?? process.env;
  const openSocket = deps.openSocket ?? ((url, headers, options) => openRawSocket(url, headers, options, env));
  const timeoutMs = deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const idle = new Map<string, { connection: Connection; timer: ReturnType<typeof setTimeout> }[]>();
  const live = new Set<Connection>();
  const cooldown = new Map<string, number>();
  let closed = false;

  function take(lane: string) {
    const entries = idle.get(lane);
    while (entries?.length) {
      const { connection, timer } = entries.pop()!;
      clearTimeout(timer);
      if (connection.open && Date.now() - connection.createdAt < MAX_AGE_MS) {
        if (!entries.length) idle.delete(lane);
        return connection;
      }
      live.delete(connection);
      connection.close();
    }
    idle.delete(lane);
    return undefined;
  }

  function release(lane: string, connection: Connection) {
    if (closed || !connection.open || Date.now() - connection.createdAt >= MAX_AGE_MS) {
      live.delete(connection);
      connection.close();
      return;
    }
    const entries = idle.get(lane) ?? [];
    const entry = { connection, timer: setTimeout(() => {
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      if (!entries.length && idle.get(lane) === entries) idle.delete(lane);
      live.delete(connection);
      connection.close();
    }, IDLE_MS) };
    entry.timer.unref?.();
    entries.push(entry);
    idle.set(lane, entries);
  }

  return {
    async fetch(url, init) {
      if (closed) throw new WebSocketUnavailableError("Upstream WebSocket is closed", { silent: true });
      if (typeof init.body !== "string") throw new WebSocketUnavailableError("WebSocket transport requires a JSON body", { silent: true });
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(init.body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        body = parsed as Record<string, unknown>;
      } catch { throw new WebSocketUnavailableError("WebSocket transport requires a JSON body", { silent: true }); }
      const target = new URL(String(url));
      // Handshake headers carry the credential applied by upstream-fallback.
      const headers = new Headers(init.headers);
      const lane = JSON.stringify([target.href, ...LANE_HEADERS.map((name) => headers.get(name))]);
      const until = cooldown.get(lane);
      if (until !== undefined && until > Date.now()) throw new WebSocketUnavailableError("WebSocket handshake recently failed", { silent: true });
      const { stream, type: _type, ...rest } = body;
      const frame = JSON.stringify({ type: "response.create", ...rest });
      const signal = init.signal ?? undefined;
      for (;;) {
        const reused = take(lane);
        let connection = reused;
        if (!connection) {
          try {
            connection = await openSocket(target.href, headers, { signal, rejectUnauthorized: init.tls?.rejectUnauthorized, timeoutMs });
          } catch (error) {
            if (error instanceof WebSocketUnavailableError && !signal?.aborted) cooldown.set(lane, Date.now() + COOLDOWN_MS);
            throw error;
          }
          cooldown.delete(lane);
          if (closed) { connection.close(); throw new WebSocketUnavailableError("Upstream WebSocket is closed", { silent: true }); }
          live.add(connection);
        }
        const result = await exchange(connection, frame, stream === true, signal, (item) => release(lane, item));
        if (result !== "stale") return result;
        live.delete(connection);
        connection.close();
        // A pooled connection can close while idle; retry once on a fresh one.
        if (!reused) throw new WebSocketUnavailableError("WebSocket closed before the first event");
      }
    },
    async close() {
      closed = true;
      for (const entries of idle.values()) for (const { timer } of entries) clearTimeout(timer);
      idle.clear();
      for (const connection of live) connection.close();
      live.clear();
    },
  };
}
