import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startService, type StartedService } from "../lib/page-service.ts";
import { connectService } from "../lib/service-client.ts";
import { serviceDirectory } from "../lib/service-contract.ts";
import { acceptKey, decodeFrames, encodeFrame } from "../lib/websocket-frames.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";

// A minimal RFC 6455 client against a raw `http.createServer` mock upstream
// that accepts upgrades with a configurable handshake policy.
interface MockSocket {
  send(text: string): void;
  socket: import("node:stream").Duplex;
}

interface UpgradeResult {
  status: number;
  body?: string;
  socket?: MockSocket;
  messages: string[];
  waitFor(predicate: (text: string) => boolean): Promise<string>;
}

function upgradeClient(port: number, path: string, headers: Record<string, string>): Promise<UpgradeResult> {
  return new Promise((resolve, reject) => {
    const key = Buffer.from("0123456789abcdef").toString("base64");
    const req = httpRequest({ hostname: "127.0.0.1", port, path, agent: false,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", ...headers } });
    req.once("upgrade", (res, socket, head) => {
      if (res.statusCode !== 101 || res.headers["sec-websocket-accept"] !== acceptKey(key)) {
        socket.destroy();
        return resolve({ status: res.statusCode ?? 0, messages: [], waitFor: () => Promise.reject(new Error("not upgraded")) });
      }
      const messages: string[] = [];
      let rest: Uint8Array = head.length ? new Uint8Array(head) : new Uint8Array(0);
      const waiters: { predicate: (text: string) => boolean; resolve: (text: string) => void }[] = [];
      const deliver = (text: string) => {
        messages.push(text);
        for (const waiter of [...waiters]) if (waiter.predicate(text)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(text); }
      };
      socket.on("data", (chunk: Buffer) => {
        const combined = Buffer.concat([rest, chunk]);
        const { frames, rest: remaining } = decodeFrames(combined);
        rest = remaining;
        for (const frame of frames) if (frame.opcode === 0x1) deliver(frame.text);
      });
      socket.on("error", () => {});
      socket.once("close", () => socket.destroy());
      resolve({
        status: 101, messages,
        socket: { socket, send(text: string) { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(encodeFrame(text, true))); } },
        waitFor(predicate) {
          const found = messages.find(predicate);
          if (found) return Promise.resolve(found);
          return new Promise((done) => waiters.push({ predicate, resolve: done }));
        },
      });
    });
    req.once("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body, messages: [], waitFor: () => Promise.reject(new Error("not upgraded")) }));
    });
    req.once("error", reject);
    req.end();
  });
}

interface MockUpstream { port: number; server: Server; handshakes: { url?: string; authorization?: string }[]; frames: Record<string, unknown>[]; httpRequests: string[] }

async function mockUpstream(t: test.TestContext, options: { respond?: (frame: Record<string, unknown>, socket: MockSocket) => void; reject?: (key: string) => number | undefined; redirect?: number } = {}): Promise<MockUpstream> {
  const handshakes: MockUpstream["handshakes"] = [], frames: Record<string, unknown>[] = [], httpRequests: string[] = [];
  const upgraded = new Set<import("node:stream").Duplex>();
  const server = createServer(async (req, res) => {
    httpRequests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (req.url?.startsWith("/v1/responses") && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "http-resp", status: "in_progress" } })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "http-resp", status: "completed", output: [] } })}\n\n`);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "r", object: "response", status: "completed", output: [] }));
  });
  server.on("upgrade", (req, socket, head) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    handshakes.push({ url: req.url, authorization: req.headers.authorization });
    if (options.redirect && req.url === "/v1/responses") {
      socket.end(`HTTP/1.1 ${options.redirect} Redirect\r\nLocation: /v1/ws-responses\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const key = (req.headers.authorization ?? "").replace(/^Bearer\\s+/i, "");
    const rejection = options.reject?.(key);
    if (rejection) {
      socket.end(`HTTP/1.1 ${rejection} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(String(req.headers["sec-websocket-key"]))}\r\n\r\n`);
    const mock: MockSocket = { socket, send(text) { socket.write(Buffer.from(encodeFrame(text, false))); } };
    let rest: Uint8Array = new Uint8Array(0);
    socket.on("data", (chunk: Buffer) => {
      const combined = Buffer.concat([rest, chunk]);
      const { frames: decoded, rest: remaining } = decodeFrames(combined);
      rest = remaining;
      for (const decodedFrame of decoded) {
        if (decodedFrame.opcode !== 0x1) continue;
        const frame = JSON.parse(decodedFrame.text);
        frames.push(frame);
        if (options.respond) options.respond(frame, mock);
        else {
          const id = "resp-" + frames.length;
          mock.send(JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } }));
          mock.send(JSON.stringify({ type: "response.output_text.delta", delta: "hi" }));
          mock.send(JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [] } }));
        }
      }
    });
    socket.on("error", () => {});
    socket.once("close", () => socket.destroy());
    // Only bytes that arrived after the 101 belong to the socket stream; the
    // client's request frame may already sit in `head`.
    if (head.length) socket.emit("data", head);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  t.after(async () => {
    for (const socket of upgraded) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: address.port, server, handshakes, frames, httpRequests };
}

// Ensure an accepted downstream mock closes its socket when the test ends.
function shutdown(mock: MockSocket) {
  if (!mock.socket.destroyed) mock.socket.destroy();
}

test("上游 WebSocket 发送 response.create 文本帧并返回 SSE 事件流", async (t) => {
  const upstream = await mockUpstream(t);
  const stateDir = await mkdtemp(join(tmpdir(), "ws-upstream-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
    enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"type":"response\.completed"/);
  assert.equal(upstream.handshakes.length, 1);
  assert.equal(upstream.handshakes[0].authorization, "Bearer good");
  assert.equal(upstream.frames.length, 1);
  assert.equal(upstream.frames[0].type, "response.create");
  assert.equal(upstream.frames[0].stream, undefined);
  assert.deepEqual(upstream.frames[0].input, [{ role: "user", content: "hi" }]);
});

test("enableWebSocket 缺省或 false 时仍走 HTTP POST 且不发起 WebSocket 握手", async (t) => {
  for (const enableWebSocket of [undefined, false]) {
    const upstream = await mockUpstream(t);
    const stateDir = await mkdtemp(join(tmpdir(), "ws-http-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const runtime = prepareRuntime({ providers: { a: {
      baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
      ...(enableWebSocket === undefined ? {} : { enableWebSocket }), protocol: "responses", stateDir,
    } } });
    t.after(() => runtime.retire());
    const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
    }));
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(upstream.handshakes.length, 0, "HTTP path must not open a WebSocket");
    assert.ok(upstream.httpRequests.includes("POST /v1/responses"));
  }
});

test("WebSocket 301/302 重定向后连接并发送请求", async (t) => {
  for (const redirect of [301, 302]) {
    const upstream = await mockUpstream(t, { redirect });
    const stateDir = await mkdtemp(join(tmpdir(), "ws-redirect-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const runtime = prepareRuntime({ providers: { a: {
      baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
      enableWebSocket: true, protocol: "responses", stateDir,
    } } });
    t.after(() => runtime.retire());
    const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
    }));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"response\.completed"/);
    assert.deepEqual(upstream.handshakes.map((item) => item.url), ["/v1/responses", "/v1/ws-responses"]);
  }
});

test("WebSocket 握手失败后回退 HTTP", async (t) => {
  const upstream = await mockUpstream(t, { reject: (key) => key === "bad" ? 503 : undefined });
  const stateDir = await mkdtemp(join(tmpdir(), "ws-http-fallback-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: { id: "pool", keys: ["bad"] },
    models: ["m"], enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "pool", new Request("http://127.0.0.1/internal/providers/a/accounts/pool/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /"type":"response\.completed"/);
  assert.deepEqual(upstream.handshakes.map((item) => item.authorization), ["Bearer bad"]);
});

test("WebSocket 握手 401 后回退 HTTP", async (t) => {
  const upstream = await mockUpstream(t, { reject: () => 401 });
  const stateDir = await mkdtemp(join(tmpdir(), "ws-401-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "bad",
    models: ["m"], enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200, "failed WebSocket handshake falls back to HTTP");
  assert.match(await response.text(), /"type":"response.completed"/);
  assert.deepEqual(upstream.handshakes.map((item) => item.authorization), ["Bearer bad"]);
});

test("下游服务端升级：错误 token 拒绝，正确 token 101 并回发事件帧", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "ws-service-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  let service: StartedService | undefined;
  const upstream = await mockUpstream(t);
  let upgraded: MockSocket[] = [];
  t.after(async () => {
    for (const mock of upgraded) shutdown(mock);
    await service?.close();
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });
  service = await startService(serviceDirectory(), 0);
  const connection = JSON.parse(await readFile(join(serviceDirectory(), "service.json"), "utf8"));
  const origin = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(origin)).text();
  const pageToken = /name="page-token" content="([^"]+)"/.exec(html)![1];
  const get = await fetch(origin + "/api/config/get", { method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": pageToken }, body: "{}" });
  const { options, revision } = await get.json() as { options: Record<string, unknown>; revision: string };
  const saved = await fetch(origin + "/api/config/set", { method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": pageToken },
    body: JSON.stringify({ options: { ...options, providers: { a: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"], enableWebSocket: true, protocol: "responses" } } }, revision }) });
  assert.equal(saved.status, 200);
  await connectService(service.port);
  const denied = await upgradeClient(service.port, "/internal/providers/a/accounts/key-1/v1/responses", { "x-service-token": "wrong" });
  assert.equal(denied.status, 403);
  const result = await upgradeClient(service.port, "/internal/providers/a/accounts/key-1/v1/responses", { "x-service-token": connection.token });
  assert.equal(result.status, 101);
  upgraded.push(result.socket!);
  t.after(() => result.socket && shutdown(result.socket));
  result.socket!.send(JSON.stringify({ type: "response.create", model: "m", input: "hi" }));
  const completed = await result.waitFor((text) => JSON.parse(text).type === "response.completed");
  assert.equal(JSON.parse(completed).type, "response.completed");
  assert.ok(result.messages.some((text) => JSON.parse(text).type === "response.created"));
  assert.equal(upstream.frames.length, 1);
  assert.equal(upstream.frames[0].type, "response.create");
  assert.deepEqual(upstream.frames[0].input, [{ role: "user", content: "hi" }]);
});
