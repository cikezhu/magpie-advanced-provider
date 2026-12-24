import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeInferenceRequest, encodeInferenceResponse, parseInferenceRequest, parseInferenceResponse,
  TranslationError, type CanonicalRequest, type CanonicalResponse,
} from "../lib/protocol-translate.ts";

test("三种协议的请求都转换为完整中间消息并改写目标模型", () => {
  const chat: CanonicalRequest = parseInferenceRequest("chat", {
    model: "public", stream: true, temperature: 0.2, max_completion_tokens: 99,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "calling", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "result" },
    ],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  });
  for (const target of ["responses", "anthropic"] as const) {
    const body = encodeInferenceRequest(chat, target, "target-model") as any;
    assert.equal(body.model, "target-model");
    assert.equal(body.stream, true);
    if (target === "responses") {
      assert.ok(body.input.some((item: any) => item.type === "function_call" && item.call_id === "c1"));
      assert.ok(body.input.some((item: any) => item.type === "function_call_output" && item.call_id === "c1" && item.output === "result"));
      assert.equal(body.max_output_tokens, 99);
    } else {
      assert.equal(body.system, "sys");
      assert.ok(body.messages.some((message: any) => message.role === "assistant" && message.content.some((block: any) => block.type === "tool_use" && block.name === "lookup")));
      assert.ok(body.messages.some((message: any) => message.role === "user" && message.content.some((block: any) => block.type === "tool_result" && block.tool_use_id === "c1")));
      assert.equal(body.max_tokens, 99);
      assert.equal(body.tools[0].input_schema.type, "object");
    }
  }

  const anthropic: CanonicalRequest = parseInferenceRequest("anthropic", {
    model: "public", max_tokens: 50,
    system: [{ type: "text", text: "sys" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "lookup", input: { q: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
  });
  const responses = encodeInferenceRequest(anthropic, "responses", "r-model") as any;
  assert.equal(responses.model, "r-model");
  assert.ok(responses.input.some((item: any) => item.type === "function_call" && item.name === "lookup"));
  assert.ok(responses.input.some((item: any) => item.type === "function_call_output" && item.output === "ok"));
});

test("响应工具调用在协议之间双向转换", () => {
  const chat = parseInferenceResponse("chat", { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] } }], usage: { prompt_tokens: 2, completion_tokens: 3 } });
  const anthropic = encodeInferenceResponse("anthropic", chat, "public", "msg_1", 10) as any;
  assert.equal(anthropic.content[0].type, "tool_use");
  assert.equal(anthropic.content[0].input.q, 1);
  assert.equal(anthropic.stop_reason, "tool_use");

  const parsedAnthropic = parseInferenceResponse("anthropic", { content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "t1", name: "do", input: { a: 1 } }],
    stop_reason: "tool_use", usage: { input_tokens: 4, output_tokens: 5 } });
  const responses = encodeInferenceResponse("responses", parsedAnthropic, "public", "resp_1", 10) as any;
  assert.ok(responses.output.some((item: any) => item.type === "function_call" && item.name === "do" && item.call_id === "t1"));
  assert.equal(responses.usage.total_tokens, 9);
  assert.equal(responses.model, "public");
});

test("Responses client_metadata 保留在同协议上游请求中", () => {
  const metadata = { source: "codex", session: "s1" };
  const request = parseInferenceRequest("responses", {
    model: "public", input: "hello", client_metadata: metadata,
  });
  assert.deepEqual(request.messages, [{ role: "user", parts: [{ type: "text", text: "hello" }] }]);
  assert.deepEqual(encodeInferenceRequest(request, "responses", "upstream").client_metadata, metadata);
  assert.throws(() => encodeInferenceRequest(request, "chat", "upstream"), TranslationError);
});

test("无法无损转换的字段和内容明确拒绝而不是丢弃", () => {
  const responses = parseInferenceRequest("responses", { model: "p", input: "hi", reasoning: { effort: "high" } });
  assert.throws(() => encodeInferenceRequest(responses, "chat", "m"), TranslationError);
  assert.doesNotThrow(() => encodeInferenceRequest(responses, "responses", "m"));
  assert.throws(() => parseInferenceRequest("chat", { model: "p", messages: [{ role: "user", content: "hi" }], n: 2 }), TranslationError);
  assert.throws(() => parseInferenceRequest("chat", { model: "p", messages: [{ role: "user", content: [{ type: "input_audio" }] }] }), TranslationError);
  assert.throws(() => parseInferenceRequest("responses", { model: "p", input: "hi", tools: [{ type: "web_search" }] }), TranslationError);
  const opaque = parseInferenceResponse("responses", { status: "completed", output: [{ type: "reasoning", encrypted_content: "enc" }], usage: {} });
  assert.throws(() => encodeInferenceResponse("anthropic", opaque, "p", "id", 1), TranslationError);
  assert.doesNotThrow(() => encodeInferenceResponse("responses", opaque, "p", "id", 1));
});

import { encodeStream, streamEvents } from "../lib/protocol-translate.ts";

function sseBody(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } });
}

async function convertStream(source: "responses" | "chat" | "anthropic", target: "responses" | "chat" | "anthropic", chunks: string[]) {
  const events = streamEvents(source, sseBody(chunks));
  const output = encodeStream(target, events, "public-model", "public-id", 10);
  return new Response(output).text();
}

test("三种协议的流式文本和工具事件可以互相转换", async () => {
  const chatChunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "hel" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const asResponses = await convertStream("chat", "responses", chatChunks);
  assert.match(asResponses, /response\.output_text\.delta/);
  assert.match(asResponses, /"delta":"hel"/);
  assert.match(asResponses, /"delta":"lo"/);
  assert.match(asResponses, /response\.completed/);

  const asAnthropic = await convertStream("chat", "anthropic", chatChunks);
  assert.match(asAnthropic, /message_start/);
  assert.match(asAnthropic, /text_delta/);
  assert.match(asAnthropic, /message_delta/);
  assert.match(asAnthropic, /message_stop/);

  const responsesChunks = [
    `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "call-1", name: "lookup" } })}\n\n`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"q\":1}" })}\n\n`,
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "function_call", call_id: "call-1", name: "lookup", arguments: "{\"q\":1}" }], usage: { input_tokens: 3, output_tokens: 4 } } })}\n\n`,
  ];
  const asChat = await convertStream("responses", "chat", responsesChunks);
  assert.match(asChat, /"tool_calls"/);
  assert.match(asChat, /"name":"lookup"/);
  assert.match(asChat, /\[DONE\]/);

  const anthropicChunks = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "lookup" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\":1}" } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const fromAnthropic = await convertStream("anthropic", "responses", anthropicChunks);
  assert.match(fromAnthropic, /response\.output_item\.added/);
  assert.match(fromAnthropic, /"name":"lookup"/);
  assert.match(fromAnthropic, /"delta":"\{\\"q\\":1\}"/);
  assert.match(fromAnthropic, /response\.completed/);
});
