import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareRuntime } from "../lib/provider-runtime.ts";
import { clientIdentityHeaders } from "../lib/provider-config.ts";

const signal = () => new AbortController().signal;

test("client identity applies protocol headers with configured precedence on discovery and inference", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "client-identity-"));
  const original = globalThis.fetch;
  const received: { url: string; headers: Headers }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    received.push({ url, headers: new Headers(init?.headers) });
    if (url === "https://a.example/v1/models") return Response.json({ data: [{ id: "m" }] });
    if (url === "https://pi.dev/api/models") return Response.json({});
    return Response.json({ id: "r", object: "response", status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: "https://a.example/v1", key: "configured-key", stateDir: directory,
    clientIdentity: {
      preset: "codex", userAgent: "custom-agent/1.0",
      headers: { "x-common": "common", "user-agent": "from-common" },
      protocolHeaders: { responses: { "x-proto": "responses-only", "user-agent": "from-protocol" }, anthropic: { "x-proto": "anthropic-only" } },
    },
    headers: { "x-provider": "provider", "x-common": "provider-common" },
  } } });
  t.after(async () => { await runtime.retire(); globalThis.fetch = original; await rm(directory, { recursive: true, force: true }); });

  assert.deepEqual(Object.keys(await runtime.models("a", "key-1", signal())), ["m"]);
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer stale", "user-agent": "inbound-agent",
      originator: "spoofed", "anthropic-version": "1999-01-01", "anthropic-beta": "foreign" },
    body: JSON.stringify({ model: "m", input: "hi", stream: false }),
  }));
  assert.equal(response.status, 200);
  await response.text();

  const discovery = received.find((entry) => entry.url === "https://a.example/v1/models");
  const inference = received.find((entry) => entry.url === "https://a.example/v1/responses");
  assert.ok(discovery && inference);
  for (const { headers } of [discovery, inference]) {
    assert.equal(headers.get("user-agent"), "custom-agent/1.0");
    assert.equal(headers.get("originator"), "codex_cli_rs");
    assert.equal(headers.get("x-common"), "provider-common");
    assert.equal(headers.get("x-proto"), "responses-only");
    assert.equal(headers.get("x-provider"), "provider");
    assert.equal(headers.get("authorization"), "Bearer configured-key");
    assert.equal(headers.get("anthropic-version"), null);
    assert.equal(headers.get("anthropic-beta"), null);
  }
});

test("anthropic identity keeps Anthropic headers and strips OpenAI and Codex headers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "client-identity-"));
  const original = globalThis.fetch;
  const received: Headers[] = [];
  globalThis.fetch = async (_input, init) => {
    received.push(new Headers(init?.headers));
    return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-real",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const runtime = prepareRuntime({ providers: { b: {
    protocol: "anthropic", baseURL: "https://b.example/v1", key: "anthropic-key", stateDir: directory, models: ["claude-alias"],
    clientIdentity: { preset: "claude-code", protocolHeaders: { responses: { "x-wrong": "no" }, anthropic: { "anthropic-beta": "identity-beta" } } },
  } } });
  t.after(async () => { await runtime.retire(); globalThis.fetch = original; await rm(directory, { recursive: true, force: true }); });

  const response = await runtime.forward("b", "key-1", new Request("http://127.0.0.1/internal/providers/b/accounts/key-1/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer stale", originator: "codex_cli_rs",
      "openai-organization": "org", "x-app": "spoofed" },
    body: JSON.stringify({ model: "claude-alias", max_tokens: 16, messages: [{ role: "user", content: "hi" }], stream: false }),
  }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(received.length, 1);
  const headers = received[0];
  assert.equal(headers.get("user-agent"), "claude-cli/2.1.310 (external, cli)");
  assert.equal(headers.get("x-app"), "cli");
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("anthropic-beta"), "identity-beta");
  assert.equal(headers.get("originator"), null);
  assert.equal(headers.get("openai-organization"), null);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-wrong"), null);
});

test("pi preset selects user agent per protocol and preset headers stay scoped", () => {
  const pi = clientIdentityHeaders({ preset: "pi" }, "responses");
  assert.match(pi["user-agent"], /^pi\//);
  assert.match(clientIdentityHeaders({ preset: "pi" }, "anthropic")["user-agent"], /^claude-cli\//);
  assert.equal(clientIdentityHeaders({ preset: "codex" }, "anthropic").originator, undefined);
  assert.equal(clientIdentityHeaders({ preset: "claude-code" }, "responses")["x-app"], undefined);
});
