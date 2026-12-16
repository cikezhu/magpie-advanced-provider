import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeHooks, retireRuntime } from "./runtime-fixture.ts";
import { prepareRuntime, type ProviderOptions } from "../lib/provider-runtime.ts";

const original = globalThis.fetch;
const originalState = process.env.XDG_STATE_HOME;

async function withMock(t: test.TestContext, handler: typeof fetch) {
  const directory = await mkdtemp(join(tmpdir(), "takeover-routing-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  globalThis.fetch = handler;
  t.after(async () => {
    globalThis.fetch = original;
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function host(options: ProviderOptions) {
  const hooks = await runtimeHooks(0, { client: { auth: { set: async () => {} } } }, options);
  const cfg: Record<string, any> = {};
  await hooks.config(cfg);
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "advanced-provider:takeover:takeover", metadata: { autocompact: { keyId: "takeover" } } }));
  return { hooks, cfg, loader };
}

function options(overrides: ProviderOptions = {}): ProviderOptions {
  return {
    global: { takeoverRouting: { enabled: true, order: ["a", "b"], metadata: { coder: { protocol: "responses", name: "Coder", tool_call: true } } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "key-a", models: { coder: { id: "a-real" } } },
      b: { protocol: "responses", baseURL: "https://b.example/v1", key: "key-b", models: { coder: { id: "b-real" } } },
    },
    ...overrides,
  };
}

test("接管只注册一个供应商，公开模型从所有上游推导并应用元数据覆盖", async (t) => {
  await withMock(t, async () => new Response("unused", { status: 500 }));
  const runtimeOptions = options({
    global: { takeoverRouting: { enabled: true, provider: { name: "统一入口" }, metadata: { coder: { protocol: "chat", name: "Coder override" } } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" }, onlyA: {} } },
      b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" }, onlyB: {} } },
    },
  });
  const { cfg, hooks, loader } = await host(runtimeOptions);
  assert.deepEqual(Object.keys(cfg.provider), ["advanced-provider"]);
  assert.equal(cfg.provider["advanced-provider"].name, "统一入口");
  assert.deepEqual(Object.keys(cfg.provider["advanced-provider"].models).sort(), ["coder", "onlyA", "onlyB"]);
  assert.equal(cfg.provider["advanced-provider"].models.coder.name, "Coder override");
  assert.equal(cfg.provider["advanced-provider"].models.coder.provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(cfg.provider["advanced-provider"].models.coder.id, undefined);
  assert.equal(await (await loader.fetch(loader.baseURL + "/models", { method: "GET" })).json().then((body: any) => body.data.length), 3);
  const models = await hooks.provider.models({ models: cfg.provider["advanced-provider"].models });
  assert.deepEqual(Object.keys(models).sort(), ["coder", "onlyA", "onlyB"]);
  await retireRuntime(runtimeOptions);
});

test("首选 key 精确到池中的单把密钥，失败后回退并在成功后改绑", async (t) => {
  const calls: string[] = [];
  let failFirst = true;
  await withMock(t, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const key = headers.get("authorization");
    if (!url.startsWith("https://a.example/")) return Response.json({ error: { message: "only a" } }, { status: 503 });
    calls.push(key ?? "");
    if (failFirst && key === "Bearer pool-1") return Response.json({ error: { message: "try another" } }, { status: 503 });
    failFirst = false;
    return Response.json({ id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: { a: { protocol: "responses", baseURL: "https://a.example/v1", key: { id: "pool", keys: ["pool-1", "pool-2"] }, models: { coder: { id: "a-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = () => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json", "session-id": "sticky-session" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: false }) });
  const first = await send();
  assert.equal(first.status, 200);
  await first.text();
  assert.deepEqual(calls, ["Bearer pool-1", "Bearer pool-2"]);
  calls.length = 0;
  const second = await send();
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(calls, ["Bearer pool-2"], "下一轮优先使用上次成功的精确 key");
  await retireRuntime(runtimeOptions);
});

test("跨协议请求改写模型 ID 并把响应转换回公开协议", async (t) => {
  const seen: { url: string; body: any }[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    seen.push({ url, body });
    if (url.startsWith("https://a.example/")) return Response.json({ error: { message: "down" } }, { status: 502 });
    assert.equal(url, "https://b.example/v1/messages");
    assert.equal(body.model, "b-real");
    assert.equal(body.messages[0].content[0].text, "hello");
    return Response.json({ id: "m", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "text", text: "from anthropic" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", input: "hello", stream: false }) });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.model, "coder");
  assert.equal(body.output[0].content[0].text, "from anthropic");
  assert.equal(body.usage.total_tokens, 5);
  assert.equal(seen.length, 2);
  await retireRuntime(runtimeOptions);
});

test("流式响应在终态成功后提交会话和 key 绑定", async (t) => {
  let calls = 0;
  await withMock(t, async () => {
    calls++;
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: { b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = () => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json", "session-id": "stream-session" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  const first = await send();
  const text = await first.text();
  assert.match(text, /response.output_text.delta/);
  assert.match(text, /hello/);
  assert.equal(calls, 1);
  await send().then((response) => response.text());
  assert.equal(calls, 2);
  await retireRuntime(runtimeOptions);
});

test("previous_response_id 使用公开会话历史而不依赖上游响应 ID", async (t) => {
  const bodies: any[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return Response.json({ id: `upstream-${bodies.length}`, object: "response", status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: `reply-${bodies.length}` }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: { a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = (body: unknown) => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const first: any = await (await send({ model: "coder", input: "first", stream: false })).json();
  const second: any = await (await send({ model: "coder", input: "second", previous_response_id: first.id, stream: false })).json();
  assert.equal(second.output[0].content[0].text, "reply-2");
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].input.map((item: any) => typeof item === "string" ? item : item.role === "user" ? item.content[0].text : item.content?.[0]?.text),
    ["first", "reply-1", "second"]);
  await retireRuntime(runtimeOptions);
});

test("接管配置校验拒绝非 global 位置、保留 ID 和非法元数据", async (t) => {
  await withMock(t, async () => new Response("", { status: 500 }));
  assert.throws(() => prepareRuntime({ global: { takeoverRouting: { enabled: true } }, templates: { t: { takeoverRouting: {} } }, providers: {} }), /只能配置在 global/);
  assert.throws(() => prepareRuntime({ global: { takeoverRouting: { enabled: true } }, providers: { "advanced-provider": { baseURL: "https://a.example/v1", key: "k", models: [] } } }), /保留/);
  assert.throws(() => prepareRuntime({ global: { takeoverRouting: { enabled: true, metadata: { m: { protocol: "bad" } } } }, providers: {} }), /protocol/);
  assert.throws(() => prepareRuntime({ global: { takeoverRouting: { enabled: true, metadata: { m: { keys: ["x"] } } } }, providers: {} }), /不是支持/);
  assert.doesNotThrow(() => prepareRuntime({ global: { takeoverRouting: { enabled: false } }, providers: { "advanced-provider": { baseURL: "https://a.example/v1", key: "k", models: ["m"] } } }));
});

test("任一候选返回 2xx 后不再切换，即使流内随后报错", async (t) => {
  const calls: string[] = [];
  await withMock(t, async (input) => {
    const url = String(input);
    calls.push(url);
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
      `data: ${JSON.stringify({ type: "error", message: "stream broke" })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /partial/);
  assert.deepEqual(calls, ["https://a.example/v1/responses"]);
  await retireRuntime(runtimeOptions);
});

test("请求无法转换到当前候选协议时跳过并尝试后续候选", async (t) => {
  const calls: { url: string; body: any }[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "chat", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: false, reasoning: { effort: "high" } }) });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls.map((call) => call.url), ["https://b.example/v1/responses"]);
  assert.equal(calls[0].body.model, "b-real");
  assert.deepEqual(calls[0].body.reasoning, { effort: "high" });
  await retireRuntime(runtimeOptions);
});

test("公开模型清单包含自动发现结果，发现失败的上游不阻塞其他供应商", async (t) => {
  const calls: string[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://auto.example/v1/models") return Response.json({ data: [{ id: "auto-model" }, { id: "shared-model" }] });
    if (url === "https://broken.example/v1/models") return new Response("nope", { status: 500 });
    return Response.json({ data: [] });
  });
  const runtimeOptions = options({
    global: { takeoverRouting: { enabled: true, order: ["broken", "auto", "manual"] } },
    providers: {
      broken: { protocol: "responses", baseURL: "https://broken.example/v1", key: "k1" },
      auto: { protocol: "responses", baseURL: "https://auto.example/v1", key: "k2" },
      manual: { protocol: "anthropic", baseURL: "https://manual.example/v1", key: "k3", models: { "shared-model": { id: "claude-x" } } },
    },
  });
  const { cfg } = await host(runtimeOptions);
  assert.deepEqual(Object.keys(cfg.provider["advanced-provider"].models).sort(), ["auto-model", "shared-model"]);
  assert.ok(calls.includes("https://broken.example/v1/models"));
  assert.ok(calls.includes("https://auto.example/v1/models"));
  await retireRuntime(runtimeOptions);
});

test("跨协议工具调用经公开响应引用继续到同一会话", async (t) => {
  const bodies: any[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (bodies.length === 1) return Response.json({ id: "m1", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "tool_use", id: "tool-1", name: "lookup", input: { q: 1 } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 2 } });
    return Response.json({ id: "m2", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "text", text: "result 42" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } });
  });
  const runtimeOptions = options({
    global: { takeoverRouting: { enabled: true, metadata: { coder: { protocol: "responses" } } } },
    providers: { b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } } },
  });
  const { loader } = await host(runtimeOptions);
  const send = (body: unknown) => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const first: any = await (await send({ model: "coder", input: "run lookup", stream: false })).json();
  const call = first.output.find((item: any) => item.type === "function_call");
  assert.equal(call.name, "lookup");
  assert.equal(call.call_id, "tool-1");
  const second: any = await (await send({ model: "coder", previous_response_id: first.id, stream: false,
    input: [{ type: "function_call_output", call_id: "tool-1", output: "42" }] })).json();
  assert.equal(second.output[0].content[0].text, "result 42");
  assert.equal(bodies.length, 2);
  const messages = bodies[1].messages;
  assert.deepEqual(messages.map((message: any) => message.role), ["user", "assistant", "user"]);
  assert.equal(messages[1].content[0].type, "tool_use");
  assert.equal(messages[2].content[0].type, "tool_result");
  assert.equal(messages[2].content[0].tool_use_id, "tool-1");
  await retireRuntime(runtimeOptions);
});
