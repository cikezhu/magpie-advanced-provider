import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startService, type StartedService } from "../lib/page-service.ts";
import { connectService } from "../lib/service-client.ts";
import { createHooks, type HostConfig } from "../lib/provider-plugin.ts";
import { modelHeader, serviceDirectory } from "../lib/service-contract.ts";

// Exercise the actual loopback listener, client, adapter and upstream transport.
test("independent service owns secrets, revision, streaming and restart identity", async t => {
  const parent = await mkdtemp(join(tmpdir(), "provider-service-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  let service: StartedService | undefined;
  const received: { url?: string; authorization?: string; private?: string; token?: string; cookie?: string }[] = [];
  const disconnected = Promise.withResolvers<void>();
  let liveStream: ServerResponse | undefined;
  let imageBody: Uint8Array | undefined;
  const upstream = createServer(async (req, res) => {
    received.push({ url: req.url, authorization: req.headers.authorization, private: req.headers["x-model-secret"] as string,
      token: req.headers["x-service-token"] as string, cookie: req.headers.cookie });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.url?.startsWith("/v1/images/edits")) {
      imageBody = bytes;
      res.setHeader("content-type", "application/json");
      res.end('{"data":[{"b64_json":"image"}]}');
      return;
    }
    const body = bytes.toString("utf8");
    if (JSON.parse(body).stream) {
      liveStream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"stream","status":"in_progress"}}\n\n');
      res.once("close", () => disconnected.resolve());
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "response", object: "response", output: [], status: "completed" }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    await service?.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });
  service = await startService(serviceDirectory(), 0);
  const origin = `http://127.0.0.1:${service.port}`;
  const connection = JSON.parse(await readFile(join(serviceDirectory(), "service.json"), "utf8"));
  const html = await (await fetch(origin)).text();
  const pageToken = /name="page-token" content="([^"]+)"/.exec(html)![1];
  assert.notEqual(pageToken, connection.token);
  const page = (action: string, body: unknown, token = pageToken) => fetch(origin + "/api/config/" + action, {
    method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": token }, body: JSON.stringify(body),
  });
  const initial = await connectService(service.port);
  const initialPage = await (await page("get", {})).json();
  assert.deepEqual(initial.manifest.slots, []);
  assert.equal((await page("get", {}, connection.token)).status, 403);
  assert.equal((await fetch(origin + "/internal/manifest", { headers: { "x-service-token": pageToken } })).status, 403);
  assert.equal((await fetch(origin + "/internal/manifest", { headers: { "x-service-token": connection.token, origin } })).status, 403);
  const hostileHost = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin + "/internal/manifest", { headers: { host: "localhost:" + service!.port, "x-service-token": connection.token } }, response => {
      response.resume();
      resolve(response.statusCode!);
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(hostileHost, 403);
  const occupied = createServer((_, response) => response.end("not a service"));
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  const occupiedAddress = occupied.address();
  assert.ok(occupiedAddress && typeof occupiedAddress === "object");
  await assert.rejects(connectService(occupiedAddress.port), /其他程序/);
  occupied.closeAllConnections();
  await new Promise<void>(resolve => occupied.close(() => resolve()));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === "object");
  const upstreamPort = upstreamAddress.port;
  const options = { providers: { demo: { protocol: "responses", baseURL: `http://127.0.0.1:${upstreamPort}/v1`,
    key: { id: "main", key: "private-inference-key", cred: "private-checkin" }, icon: "/icon.svg", balance: "openai", stateDir: join(parent, "state"),
    models: {
      model: { id: "shared", name: "Model", tool_call: true, headers: { "x-model-secret": "private-model-value" } },
      image: { id: "shared", name: "Image", tool_call: false, modalities: { output: ["image"] }, headers: { "x-model-secret": "private-image-value" } },
    },
    checkin: { type: "code", source: "return { outcome: 'claimed' };" } } } };
  const saved = await page("set", { options, revision: initialPage.revision });
  assert.equal(saved.status, 200);
  const value = await saved.json();
  assert.notEqual(value.revision, initialPage.revision);
  assert.equal((await page("set", { options, revision: initialPage.revision })).status, 409);
  const fresh = await connectService(service.port);
  assert.notEqual(fresh.manifest.registrationRevision, initial.manifest.registrationRevision);
  assert.equal(value.registrationChanged, true);
  assert.doesNotMatch(JSON.stringify(fresh.manifest), /private-/);
  const stale = await initial.request(new Request(origin + "/internal/providers/demo/registration"));
  assert.equal(stale.status, 409);
  const stored: unknown[] = [];
  const hooks = createHooks(0, { client: { auth: { set: request => stored.push(request) } } }, fresh);
  const cfg: HostConfig = {};
  await hooks.config!(cfg);
  const serialized = JSON.stringify({ cfg, stored });
  assert.doesNotMatch(serialized, /private-inference-key|private-model-value/);
  assert.match(serialized, /advanced-provider:demo:main/);
  const endpoint = origin + "/internal/providers/demo/accounts/main";
  assert.equal((await fresh.request(new Request(endpoint + "/models", { method: "POST" }))).status, 405);
  assert.equal((await fresh.request(new Request(endpoint + "/unknown"))).status, 404);
  assert.equal((await fresh.request(new Request(origin + "/internal/providers/demo/accounts/absent/models"))).status, 401);
  assert.equal((await fresh.request(new Request(endpoint + "/checkin", { method: "POST", body: "invalid" }))).status, 404);
  assert.ok(!Object.hasOwn(hooks.auth!, "checkin"));
  const loader = await hooks.auth!.loader();
  const request = (stream: boolean) => loader.fetch(loader.baseURL + "/responses?mode=test", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer host-key", cookie: "host-cookie", [modelHeader]: "model" },
    body: JSON.stringify({ model: "model", input: "hello", stream }),
  });
  assert.equal((await loader.fetch("https://unrelated.invalid/responses")).status, 400);
  const unknown = await hooks.auth!.loader(() => ({ key: "private-inference-key" }));
  assert.equal((await unknown.fetch(loader.baseURL + "/responses")).status, 401);
  const response = await request(false);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, "response");
  assert.deepEqual(received[0], { url: "/v1/responses?mode=test", authorization: "Bearer private-inference-key", private: "private-model-value", token: undefined, cookie: undefined });
  const streaming = await request(true);
  const reader = streaming.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  await disconnected.promise;
  const binary = new Uint8Array([0, 255, 128, 10, 13, 42]);
  const image = await loader.fetch(loader.baseURL + "/images/edits?binary=1", { method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=boundary", [modelHeader]: "image" }, body: binary });
  assert.equal(image.status, 200);
  await image.json();
  assert.deepEqual(imageBody, Buffer.from(binary));
  assert.equal(received.at(-1)!.private, "private-image-value");
  const accepted = await request(true);
  const acceptedReader = accepted.body!.getReader();
  await acceptedReader.read();
  const replacement = structuredClone(options);
  replacement.providers.demo.key.key = "private-replacement-key";
  replacement.providers.demo.models.model.headers["x-model-secret"] = "private-replacement-model";
  const changed = await page("set", { options: replacement, revision: value.revision });
  assert.equal(changed.status, 200);
  const changedValue = await changed.json();
  assert.equal(changedValue.registrationChanged, false);
  assert.equal((await connectService(service.port)).manifest.registrationRevision, fresh.manifest.registrationRevision);
  await hooks.config!({});
  await hooks.provider!.models();
  const liveResponse = await request(false);
  assert.equal(liveResponse.status, 200);
  await liveResponse.json();
  assert.equal(received.at(-1)!.authorization, "Bearer private-replacement-key");
  assert.equal(received.at(-1)!.private, "private-replacement-model");
  liveStream!.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"accepted-old","status":"completed","output":[]}}\n\n');
  let remaining = "";
  const decoder = new TextDecoder();
  for (;;) {
    const chunk = await acceptedReader.read();
    if (chunk.done) break;
    remaining += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(remaining, /response.completed/);
  const reloaded = createHooks(0, {}, await connectService(service.port));
  const replacementLoader = await reloaded.auth!.loader();
  const nextResponse = await replacementLoader.fetch(replacementLoader.baseURL + "/responses", { method: "POST",
    headers: { "content-type": "application/json", [modelHeader]: "model" }, body: '{"model":"shared","input":"after save"}' });
  assert.equal(nextResponse.status, 200);
  await nextResponse.json();
  assert.equal(received.at(-1)!.authorization, "Bearer private-replacement-key");
  Object.assign(replacement.providers.demo, { name: "Renamed" });
  assert.equal((await (await page("set", { options: replacement, revision: changedValue.revision })).json()).registrationChanged, true);
  await assert.rejects(hooks.config!({}), /供应商注册已变更/);
  await assert.rejects(hooks.provider!.models(), /供应商注册已变更/);
  await assert.rejects(hooks.auth!.usage!(), /供应商注册已变更/);
  assert.equal((await request(false)).status, 409);
  const stoppedRevision = fresh.manifest.registrationRevision;
  await service.close();
  service = undefined;
  await assert.rejects(fresh.request(new Request(origin + "/internal/providers/demo/registration")), /服务不可用/);
  service = await startService(serviceDirectory(), 0);
  const restarted = await connectService(service.port);
  assert.notEqual(restarted.manifest.registrationRevision, stoppedRevision);
  assert.equal(restarted.manifest.slots[0]!.id, "demo");
  const stop = await restarted.request(new Request(restarted.origin + "/internal/stop", { method: "POST" }));
  assert.equal(stop.status, 202);
  await service.closed;
});
