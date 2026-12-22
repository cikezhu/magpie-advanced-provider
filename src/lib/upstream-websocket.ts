// Upstream Responses WebSocket transport. The default socket opens a raw
// RFC 6455 client over node:http/node:https so handshake headers (authorization)
// are carried identically in Node and Bun. Compaction, summaries, management
// and discovery routes stay on HTTP: only POST /responses requests use this
// transport.
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ProviderConfig } from "./provider-config.ts";
import type { Affinity, UpstreamAttribution, UpstreamFetch, UpstreamInit } from "./upstream-fallback.ts";
import { acceptKey, closeFrame, decodeFrames, encodeFrame, pongFrame, type WebSocketLike } from "./websocket-frames.ts";

export type { WebSocketLike };

const TERMINAL: Record<string, true> = {
  "response.completed": true, "response.incomplete": true, "response.failed": true, "response.cancelled": true,
};
const TERMINAL_OR_ERROR: Record<string, true> = { ...TERMINAL, error: true };

export interface UpstreamWebSocketDependencies {
  createSocket?: (url: string, headers: Headers, signal?: AbortSignal) => Promise<WebSocketLike>;
  fetchImpl?: UpstreamFetch;
}

export interface UpstreamWebSocket {
  fetch(url: string | URL, init: UpstreamInit, affinity?: Affinity, attribution?: UpstreamAttribution): Promise<Response>;
  close(): Promise<void>;
}

function notSupported(): never {
  throw new Error("WebSocket transport only supports POST /responses");
}

function handshakeError(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`WebSocket handshake failed: ${detail}`);
}

function eventType(event: unknown): string | undefined {
  if (!event || typeof event !== "object" || !("type" in event)) return undefined;
  return typeof event.type === "string" && event.type ? event.type : undefined;
}

// RFC 6455 client over node:http/node:https. The handshake request carries the
// account credential and custom headers; server frames arrive unmasked.
function openRawSocket(url: string, headers: Headers, signal?: AbortSignal, redirects = 0): Promise<WebSocketLike> {
  const target = new URL(url);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const key = randomBytes(16).toString("base64");
  const requestHeaders: Record<string, string> = {};
  for (const [name, value] of headers) requestHeaders[name] = value;
  requestHeaders.Connection = "Upgrade";
  requestHeaders.Upgrade = "websocket";
  requestHeaders["Sec-WebSocket-Key"] = key;
  requestHeaders["Sec-WebSocket-Version"] = "13";
  return new Promise<WebSocketLike>((resolve, reject) => {
    const request = (secure ? httpsRequest : httpRequest)({
      hostname: target.hostname, port: target.port || (secure ? 443 : 80), path: target.pathname + target.search,
      method: "GET", headers: requestHeaders, agent: false, ...(signal ? { signal } : {}),
    });
    let settled = false;
    const fail = (error: Error) => { if (settled) return; settled = true; reject(error); };
    request.once("upgrade", (response: IncomingMessage, socket: Duplex, head: Buffer) => {
      const accept = response.headers["sec-websocket-accept"];
      if (response.statusCode !== 101 || accept !== acceptKey(key)) {
        socket.destroy();
        fail(new Error(`unexpected handshake response ${response.statusCode ?? 0}`));
        return;
      }
      settled = true;
      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const emit = (type: string, event: unknown) => { for (const listener of [...(listeners.get(type) ?? [])]) listener(event); };
      let rest: Uint8Array = head.length ? new Uint8Array(head) : new Uint8Array(0);
      socket.on("data", (chunk: Buffer) => {
        const combined = Buffer.concat([rest, chunk]);
        const { frames, rest: remaining } = decodeFrames(combined);
        rest = remaining;
        for (const frame of frames) {
          if (frame.opcode === 0x1) emit("message", { data: frame.text });
          else if (frame.opcode === 0x8) {
            if (!socket.destroyed && !socket.writableEnded) socket.end(Buffer.from(closeFrame(1000, "", true)));
            emit("close", { code: 1000 });
          } else if (frame.opcode === 0x9 && !socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(pongFrame()));
        }
      });
      socket.on("error", (error) => emit("error", { error }));
      socket.once("close", () => emit("close", { code: 1000 }));
      resolve({
        send(data: string) { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(encodeFrame(data, true))); },
        close(code = 1000, reason = "") {
          if (socket.destroyed || socket.writableEnded) return;
          socket.end(Buffer.from(closeFrame(code, reason, true)));
        },
        addEventListener(type, listener) {
          const set = listeners.get(type) ?? new Set();
          set.add(listener as (event: unknown) => void);
          listeners.set(type, set);
        },
        removeEventListener(type, listener) { listeners.get(type)?.delete(listener as (event: unknown) => void); },
      });
    });
    request.once("response", (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if ((status === 301 || status === 302) && location) {
        response.resume();
        response.socket?.destroy();
        if (redirects >= 10) {
          fail(new Error("too many WebSocket redirects"));
          return;
        }
        const redirected = new URL(location, target);
        if (!["http:", "https:", "ws:", "wss:"].includes(redirected.protocol)) {
          fail(new Error(`unsupported WebSocket redirect protocol ${redirected.protocol}`));
          return;
        }
        const nextHeaders = new Headers(headers);
        if (redirected.host !== target.host || redirected.protocol !== target.protocol) nextHeaders.delete("authorization");
        settled = true;
        openRawSocket(redirected.toString(), nextHeaders, signal, redirects + 1).then(resolve, reject);
        return;
      }
      // Non-101 responses (401/503/...) are not upgrades; drop the connection
      // so its socket cannot stay alive as a keep-alive handle.
      response.resume();
      response.socket?.destroy();
      fail(new Error(`unexpected handshake response ${status}`));
    });
    request.once("error", (error) => fail(error));
    request.end();
  });
}

interface SocketHandlers {
  socket: WebSocketLike;
  onMessage(event: unknown): void;
  onClose(): void;
  onError(event: unknown): void;
  onAbort(): void;
  cleanup(): void;
}

export async function createUpstreamWebSocket(config: ProviderConfig, id: string, deps: UpstreamWebSocketDependencies = {}): Promise<UpstreamWebSocket> {
  const createSocket = deps.createSocket ?? openRawSocket;
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  let active: SocketHandlers | undefined;
  void id;
  void config;

  async function open(url: URL, headers: Headers, signal?: AbortSignal): Promise<WebSocketLike> {
    try {
      return await createSocket(url.toString(), headers, signal);
    } catch (error) {
      throw handshakeError(error);
    }
  }

  function wire(socket: WebSocketLike, signal: AbortSignal | undefined, stream: ReadableStreamDefaultController<Uint8Array>, state: { ended: boolean; terminal: boolean }, onDone: () => void): SocketHandlers {
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    const finish = () => { state.ended = true; onDone(); };
    const fail = (reason: unknown) => {
      if (state.ended) return;
      state.ended = true;
      try { stream.error(reason ?? new Error("WebSocket closed before a terminal event")); } catch {}
      onDone();
    };
    const handlers: SocketHandlers = {
      socket,
      onMessage(event) {
        const data = event && typeof event === "object" && "data" in event ? event.data : undefined;
        const text = typeof data === "string" ? data : data instanceof Uint8Array ? decoder.decode(data) : undefined;
        if (text === undefined || state.ended) return;
        if (text === "[DONE]") {
          state.terminal = true;
          try { stream.close(); } catch {}
          finish();
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return; }
        const type = eventType(parsed);
        const sse = `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(parsed)}\n\n`;
        try { stream.enqueue(encoder.encode(sse)); } catch {}
        if (type && TERMINAL_OR_ERROR[type]) {
          state.terminal = true;
          try { stream.close(); } catch {}
          finish();
        }
      },
      onClose() { if (state.terminal) finish(); else fail(new Error("WebSocket closed before a terminal event")); },
      onError(event) {
        const detail = event && typeof event === "object" && "error" in event ? event.error : undefined;
        fail(detail ?? new Error("WebSocket error"));
      },
      onAbort() {
        try { socket.close(1000); } catch {}
        fail(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      },
      cleanup() {
        socket.removeEventListener("message", handlers.onMessage);
        socket.removeEventListener("close", handlers.onClose);
        socket.removeEventListener("error", handlers.onError);
        signal?.removeEventListener("abort", handlers.onAbort);
        try { socket.close(1000); } catch {}
      },
    };
    return handlers;
  }

  async function run(url: string | URL, init: UpstreamInit): Promise<Response> {
    if (closed) throw new Error("Upstream WebSocket is closed");
    const target = new URL(String(url));
    if ((init.method && init.method !== "POST") || !target.pathname.endsWith("/responses")) notSupported();
    if (typeof init.body !== "string") throw new Error("WebSocket transport requires a JSON body");
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(init.body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch { throw new Error("WebSocket transport requires a JSON body"); }
    // Handshake headers already carry the account credential applied by the
    // upstream fallback stage; this layer never adds authentication.
    const headers = new Headers(init.headers);
    const socket = await open(target, headers, init.signal ?? undefined);
    const state = { ended: false, terminal: false };
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>();
    let handlers: SocketHandlers | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { handlers = wire(socket, init.signal ?? undefined, controller, state, resolveDone); },
      cancel() {
        state.ended = true;
        handlers?.cleanup();
        resolveDone();
      },
    });
    handlers!.socket.addEventListener("message", handlers!.onMessage);
    handlers!.socket.addEventListener("close", handlers!.onClose);
    handlers!.socket.addEventListener("error", handlers!.onError);
    init.signal?.addEventListener("abort", handlers!.onAbort, { once: true });
    const outgoing: Record<string, unknown> = { ...body, type: "response.create" };
    delete outgoing.stream;
    try {
      socket.send(JSON.stringify(outgoing));
    } catch (error) {
      state.ended = true;
      handlers!.cleanup();
      throw handshakeError(error);
    }
    active = handlers;
    // Release the same connection once the response reaches a terminal event;
    // the next fetch reconnects.
    done.then(() => {
      handlers!.cleanup();
      if (active === handlers) active = undefined;
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }

  return {
    fetch(url, init) {
      // One response in flight per shared connection; a failed run must not
      // block the next request.
      const task = tail.then(() => run(url, init));
      tail = task.then(() => {}, () => {});
      return task;
    },
    async close() {
      closed = true;
      active?.cleanup();
      active = undefined;
      await tail.catch(() => {});
    },
  };
}
