import { randomUUID } from "node:crypto";
import { PROTOCOLS } from "./provider-config.ts";
import type { ModelConfig, ModelMap, ProviderConfig } from "./provider-config.ts";
import type { ProviderDescriptor } from "./service-contract.ts";
import { clientSessionKey } from "./session-identity.ts";
import { BODY_LIMIT, readText } from "./session-http.ts";
import { SessionStore, hash } from "./session-store.ts";
import { TAKEOVER_PROVIDER_ID, TAKEOVER_SYNTHETIC_KEY_ID, type TakeoverModelMetadata, type TakeoverRoutingConfig } from "./takeover-config.ts";
import {
  TranslationError, collectStreamResponse, encodeInferenceRequest, encodeInferenceResponse, encodeStream, opaqueSource, parseInferenceRequest,
  parseInferenceResponse, streamEvents, type CanonicalMessage, type CanonicalPart, type CanonicalRequest, type CanonicalResponse,
  type CanonicalStreamEvent,
} from "./protocol-translate.ts";
import type { JsonObject, Protocol } from "./types.ts";

const NAMESPACE = "takeover-routing";

export interface TakeoverProviderView {
  id: string;
  name: string;
  protocol: Protocol;
  config: ProviderConfig;
  accounts: {
    keyId: string;
    authKey: string;
    keys: string[];
    models(signal?: AbortSignal): Promise<ModelMap>;
    forward(key: string, request: Request): Promise<Response>;
  }[];
}

interface CatalogProvider {
  provider: TakeoverProviderView;
  accounts: { account: TakeoverProviderView["accounts"][number]; model: ModelConfig }[];
}

interface CatalogEntry {
  alias: string;
  protocol: Protocol;
  model: ModelConfig;
  providers: CatalogProvider[];
}

interface Candidate {
  identity: string;
  providerId: string;
  accountKeyId: string;
  keyHash: string;
  key: string;
  alias: string;
  targetId: string;
  targetProtocol: Protocol;
  targetModel: ModelConfig;
  forward(key: string, request: Request): Promise<Response>;
}

interface PreferredKey {
  identity: string;
  providerId: string;
  accountKeyId: string;
  keyHash: string;
  alias: string;
  targetId: string;
  targetProtocol: Protocol;
}

interface SessionRecord extends JsonObject {
  preferred?: PreferredKey;
}

interface HistoryRecord extends JsonObject {
  model: string;
  protocol: Protocol;
  messages: CanonicalMessage[];
  preferred?: PreferredKey;
}

interface AttemptFailure { status: number; message: string }

function jsonError(protocol: Protocol, status: number, message: string, code = "takeover_error") {
  const body = protocol === "anthropic"
    ? { type: "error", error: { type: code, message } }
    : { error: { message, type: code === "invalid_request" ? "invalid_request_error" : "api_error", code } };
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function upstreamMessage(text: string) {
  try {
    const body = JSON.parse(text) as JsonObject;
    const error = body?.error;
    if (error && typeof error === "object" && typeof (error as JsonObject).message === "string") return (error as JsonObject).message as string;
    if (typeof body?.message === "string") return body.message;
  } catch { /* Use the category below. */ }
  return "";
}

function withoutSecrets(text: string) {
  return text.replace(/(?:Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
}

export function publicTakeoverModel(alias: string, metadata: Partial<TakeoverModelMetadata> | undefined, base: ModelConfig, protocol: Protocol): ModelConfig {
  const { keys: _keys, headers: _headers, id: _id, provider: _provider, ...rest } = base;
  const merged: JsonObject = {
    ...rest,
    ...(metadata ? Object.fromEntries(Object.entries(metadata).filter(([key, value]) => key !== "protocol" && value !== undefined)) : {}),
    name: metadata?.name ?? (typeof rest.name === "string" && rest.name ? rest.name : alias),
    tool_call: metadata?.tool_call ?? rest.tool_call ?? true,
    provider: { npm: PROTOCOLS[protocol].npm },
  };
  delete merged.id;
  return merged as ModelConfig;
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asMessages(value: unknown): CanonicalMessage[] {
  return Array.isArray(value) ? value as CanonicalMessage[] : [];
}

function responseMessage(response: CanonicalResponse): CanonicalMessage {
  return { role: "assistant", parts: response.parts.filter((part) => part.type !== "image" && part.type !== "tool_result") };
}

async function* synthesizeStream(response: CanonicalResponse): AsyncGenerator<CanonicalStreamEvent> {
  let toolIndex = 0;
  for (const part of response.parts) {
    if (part.type === "text") yield { type: "text", text: part.text };
    else if (part.type === "reasoning") yield { type: "reasoning", text: part.text };
    else if (part.type === "tool_call") {
      yield { type: "tool_start", index: toolIndex, id: part.id, name: part.name };
      if (part.arguments) yield { type: "tool_args", index: toolIndex, delta: part.arguments };
      toolIndex++;
    }
  }
  yield { type: "usage", inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens };
  yield { type: "finish", reason: response.finishReason };
}

function modelFingerprint(model: ModelConfig) {
  const { headers: _headers, keys: _keys, ...rest } = model;
  return JSON.stringify(rest);
}

export class TakeoverRouter {
  readonly descriptor: ProviderDescriptor;
  private readonly config: TakeoverRoutingConfig;
  private readonly providers: TakeoverProviderView[];
  private readonly store: SessionStore;
  private readonly started: Promise<void>;
  private readonly providerModels = new Map<string, Promise<Map<string, ModelMap>>>();
  private catalogCache?: Promise<Map<string, CatalogEntry>>;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: { config: TakeoverRoutingConfig; providers: TakeoverProviderView[]; stateDir: string }) {
    this.config = options.config;
    this.providers = options.providers;
    this.store = new SessionStore(options.stateDir);
    this.started = this.store.start();
    this.descriptor = {
      id: TAKEOVER_PROVIDER_ID,
      name: options.config.provider.name ?? "高级供应商",
      npm: PROTOCOLS.responses.npm,
      searches: false,
      manualModels: true,
      usage: false,
      accounts: [{ keyId: TAKEOVER_SYNTHETIC_KEY_ID, authKey: TAKEOVER_PROVIDER_ID, ...(options.config.provider.name ? { name: options.config.provider.name } : {}) }],
    };
  }

  private loadProviderModels(provider: TakeoverProviderView, refresh = false) {
    let pending = refresh ? undefined : this.providerModels.get(provider.id);
    if (!pending) {
      pending = (async () => {
        const accounts = new Map<string, ModelMap>();
        await Promise.all(provider.accounts.map(async (account) => {
          try { accounts.set(account.keyId, await account.models()); }
          catch { /* Discovery failures only remove that account's automatic models. */ }
        }));
        return accounts;
      })();
      this.providerModels.set(provider.id, pending);
    }
    return pending;
  }

  private buildCatalog(signal?: AbortSignal, refresh = false) {
    if (refresh) this.providerModels.clear();
    const build = (async () => {
      const result = new Map<string, CatalogEntry>();
      const providerOrder = [...this.providers];
      const loaded = await Promise.all(providerOrder.map(async (provider) => ({ provider, models: await this.loadProviderModels(provider, refresh) })));
      for (const { provider, models } of loaded) {
        signal?.throwIfAborted();
        const byAlias = new Map<string, CatalogProvider["accounts"]>();
        for (const account of provider.accounts) {
          const accountModels = models.get(account.keyId);
          if (!accountModels) continue;
          for (const [alias, model] of Object.entries(accountModels)) {
            let entries = byAlias.get(alias);
            if (!entries) byAlias.set(alias, entries = []);
            entries.push({ account, model });
          }
        }
        for (const [alias, accounts] of byAlias) {
          let entry = result.get(alias);
          if (!entry) {
            const base = accounts[0].model;
            const protocol = provider.protocol;
            const override = this.config.metadata.get(alias);
            const publicProtocol = override?.protocol ?? protocol;
            entry = { alias, protocol: publicProtocol, model: publicTakeoverModel(alias, override, base, publicProtocol), providers: [] };
            result.set(alias, entry);
          }
          entry.providers.push({ provider, accounts });
        }
      }
      return result;
    })();
    return build;
  }

  private catalog(signal?: AbortSignal, refresh = false) {
    if (refresh || !this.catalogCache) {
      const pending = this.buildCatalog(signal, refresh);
      this.catalogCache = pending;
      pending.catch(() => { if (this.catalogCache === pending) this.catalogCache = undefined; });
    }
    return this.catalogCache;
  }

  async registration(signal: AbortSignal) {
    const catalog = await this.catalog(signal, true);
    const models = Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, entry.model])) as ModelMap;
    return { models, ...(this.config.provider.icon ? { icon: this.config.provider.icon } : {}) };
  }

  async models(signal?: AbortSignal) {
    const catalog = await this.catalog(signal, true);
    return Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, entry.model])) as ModelMap;
  }

  private candidatesFor(entry: CatalogEntry): Candidate[] {
    const candidates: Candidate[] = [];
    for (const providerEntry of entry.providers) {
      const provider = providerEntry.provider;
      for (const { account, model } of providerEntry.accounts) {
        if (!account.keys.length) continue;
        const targetId = model.id ?? entry.alias;
        const fingerprint = modelFingerprint(model);
        for (const key of account.keys) {
          const keyHash = hash(JSON.stringify([provider.id, account.keyId, key]));
          const identity = hash(JSON.stringify([provider.id, account.keyId, keyHash, entry.alias, targetId, provider.protocol, fingerprint]));
          candidates.push({
            identity, providerId: provider.id, accountKeyId: account.keyId, keyHash, key, alias: entry.alias,
            targetId, targetProtocol: provider.protocol, targetModel: model, forward: account.forward,
          });
        }
      }
    }
    return candidates;
  }

  private preferredFrom(candidate: Candidate): PreferredKey {
    return { identity: candidate.identity, providerId: candidate.providerId, accountKeyId: candidate.accountKeyId, keyHash: candidate.keyHash,
      alias: candidate.alias, targetId: candidate.targetId, targetProtocol: candidate.targetProtocol };
  }

  private async loadRecord<T extends JsonObject>(kind: string, id: string): Promise<T | null> {
    await this.started;
    try { return await this.store.get<T>(NAMESPACE, kind, id); }
    catch { return null; }
  }

  private async putRecord(kind: string, id: string, value: JsonObject) {
    await this.started;
    await this.store.put(NAMESPACE, kind, id, value);
  }

  private async acquire(key: string, signal: AbortSignal): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.queues.get(key) ?? Promise.resolve();
    const current = previous.then(() => gate);
    this.queues.set(key, current);
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      }),
    ]);
    return () => {
      release();
      if (this.queues.get(key) === current) this.queues.delete(key);
    };
  }

  async forward(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/internal\/providers\/[^/]+\/accounts\/[^/]+\/v1\/(.*)$/.exec(url.pathname);
    if (!match) return jsonError("responses", 404, "接口不存在", "not_found");
    const suffix = match[1];
    if (request.method === "GET" && /^models(?:\/.*)?$/.test(suffix)) {
      const catalog = await this.catalog(request.signal);
      return Response.json({ object: "list", data: [...catalog.keys()].map((id) => ({ id, object: "model", created: 0, owned_by: TAKEOVER_PROVIDER_ID })) }, { headers: { "cache-control": "no-store" } });
    }
    const routeProtocol: Protocol | undefined = suffix === "responses" ? "responses" : suffix === "chat/completions" ? "chat" : suffix === "messages" ? "anthropic" : undefined;
    if (!routeProtocol) return jsonError("responses", 400, "接管路由只支持 Responses、Chat Completions 和 Anthropic 消息推理", "unsupported_route");
    if (request.method !== "POST") return jsonError(routeProtocol, 405, "仅支持 POST", "method_not_allowed");
    let raw: string;
    try { raw = await readText(request.body, BODY_LIMIT); }
    catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 413;
      return jsonError(routeProtocol, status, "请求体过大或无法读取", "body_too_large");
    }
    let body: JsonObject;
    try { body = JSON.parse(raw); if (!isObject(body)) throw new Error("object"); }
    catch { return jsonError(routeProtocol, 400, "请求体必须是 JSON 对象", "invalid_json"); }
    const model = typeof body.model === "string" ? body.model : "";
    if (!model) return jsonError(routeProtocol, 400, "请求缺少 model", "invalid_request");
    const catalog = await this.catalog(request.signal);
    const entry = catalog.get(model);
    if (!entry) return jsonError(routeProtocol, 404, "公开模型不存在或当前没有可用上游", "model_not_found");
    if (entry.protocol !== routeProtocol) return jsonError(routeProtocol, 400, `公开模型 ${model} 使用 ${entry.protocol} 协议，请通过对应接口调用`, "protocol_mismatch");
    let canonical: CanonicalRequest;
    try { canonical = parseInferenceRequest(entry.protocol, body); }
    catch (error) {
      if (error instanceof TranslationError) return jsonError(routeProtocol, 422, error.message, "unsupported_content");
      throw error;
    }
    const candidates = this.candidatesFor(entry);
    if (!candidates.length) return jsonError(routeProtocol, 503, "没有可用的上游账号或密钥", "no_route");

    const sessionKey = clientSessionKey(request.headers, { ...body, model });
    const referenceKey = canonical.previousResponseId ? "response:" + canonical.previousResponseId : canonical.conversation ? "conversation:" + canonical.conversation : undefined;
    const lockKey = sessionKey ? "session:" + sessionKey : referenceKey ? "reference:" + referenceKey : undefined;
    let release: (() => void) | undefined;
    if (lockKey) {
      try { release = await this.acquire(lockKey, request.signal); }
      catch { return jsonError(routeProtocol, 499, "请求已取消", "cancelled"); }
    }
    let released = false;
    const finish = () => { if (!released) { released = true; release?.(); } };
    try {
      const result = await this.routeRequest({ request, canonical, entry, candidates, sessionKey, routeProtocol });
      if (result.done) void result.done.then(finish, finish);
      else finish();
      return result.response;
    } catch (error) {
      finish();
      if (request.signal.aborted) return jsonError(routeProtocol, 499, "请求已取消", "cancelled");
      if (error instanceof TranslationError) return jsonError(routeProtocol, 422, error.message, "unsupported_content");
      return jsonError(routeProtocol, 502, "接管路由无法完成请求", "takeover_failed");
    }
  }

  private async routeRequest(input: {
    request: Request; canonical: CanonicalRequest; entry: CatalogEntry; candidates: Candidate[]; sessionKey: string | null; routeProtocol: Protocol;
  }): Promise<{ response: Response; done?: Promise<void> }> {
    const { request, canonical, entry, sessionKey, routeProtocol } = input;
    let candidates = input.candidates;
    const responseRecord = canonical.previousResponseId ? await this.loadRecord<HistoryRecord>("response", canonical.previousResponseId) : null;
    if (canonical.previousResponseId && !responseRecord) return { response: jsonError(routeProtocol, 400, "找不到引用的公开响应", "previous_response_not_found") };
    if (responseRecord && responseRecord.model !== entry.alias) return { response: jsonError(routeProtocol, 400, "引用的公开响应不属于当前模型", "previous_response_model_mismatch") };
    const conversationRecord = canonical.conversation ? await this.loadRecord<HistoryRecord>("conversation", canonical.conversation) : null;
    const sessionRecord = sessionKey ? await this.loadRecord<SessionRecord>("session", sessionKey) : null;
    const historyBase: CanonicalMessage[] = responseRecord ? asMessages(responseRecord.messages)
      : conversationRecord ? asMessages(conversationRecord.messages) : [];
    const hasReference = Boolean(responseRecord || conversationRecord);
    const fullMessages: CanonicalMessage[] = hasReference ? [...historyBase, ...canonical.messages] : canonical.messages;
    const preferred = sessionRecord?.preferred ?? responseRecord?.preferred ?? conversationRecord?.preferred;
    if (preferred) {
      const index = candidates.findIndex((candidate) => candidate.identity === preferred.identity
        && candidate.providerId === preferred.providerId && candidate.accountKeyId === preferred.accountKeyId && candidate.keyHash === preferred.keyHash
        && candidate.alias === preferred.alias && candidate.targetId === preferred.targetId && candidate.targetProtocol === preferred.targetProtocol);
      if (index > 0) candidates = [candidates[index], ...candidates.slice(0, index), ...candidates.slice(index + 1)];
    }
    const requestForAttempt: CanonicalRequest = { ...canonical, messages: fullMessages };
    const stream = canonical.stream;
    const publicId = routeProtocol === "responses" ? `resp_${randomUUID().replaceAll("-", "")}` : routeProtocol === "chat" ? `chatcmpl-${randomUUID().replaceAll("-", "")}` : `msg_${randomUUID().replaceAll("-", "")}`;
    const created = Math.floor(Date.now() / 1000);
    let lastFailure: AttemptFailure = { status: 502, message: "没有可用的上游路由" };

    for (const candidate of candidates) {
      if (request.signal.aborted) break;
      let targetBody: JsonObject;
      try {
        targetBody = encodeInferenceRequest(requestForAttempt, candidate.targetProtocol, candidate.targetId, { maxTokens: candidate.targetModel.limit?.output, source: opaqueSource(candidate.providerId, candidate.targetId) });
      } catch (error) {
        if (error instanceof TranslationError) { lastFailure = { status: 422, message: error.message }; continue; }
        throw error;
      }
      const headers = new Headers(request.headers);
      for (const name of ["content-length", "content-type", "host", "accept", "x-advanced-provider-model", "connection", "transfer-encoding"]) headers.delete(name);
      headers.set("content-type", "application/json");
      headers.set("accept", stream ? "text/event-stream" : "application/json");
      if (candidate.targetProtocol === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
      if (candidate.targetProtocol !== "anthropic") { headers.delete("anthropic-version"); headers.delete("anthropic-beta"); }
      const origin = new URL(request.url).origin;
      const targetURL = `${origin}/internal/providers/${candidate.providerId}/accounts/${candidate.accountKeyId}/v1/${PROTOCOLS[candidate.targetProtocol].path}`;
      let response: Response;
      try {
        response = await candidate.forward(candidate.key, new Request(targetURL, {
          method: "POST", headers, body: JSON.stringify(targetBody), signal: request.signal, redirect: "error",
        }));
      } catch (error) {
        if (request.signal.aborted) break;
        lastFailure = { status: 502, message: "上游连接失败" };
        continue;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const message = upstreamMessage(text) || `上游返回 HTTP ${response.status}`;
        lastFailure = { status: response.status >= 400 && response.status < 600 ? response.status : 502,
          message: withoutSecrets(message).split(candidate.key).join("[REDACTED]") };
        continue;
      }
      const contentType = response.headers.get("content-type") ?? "";
      const sse = contentType.includes("text/event-stream");
      if (stream) {
        if (sse) {
          if (!response.body) return { response: jsonError(routeProtocol, 502, "上游没有返回响应正文", "upstream_empty") };
          return this.streamingOutcome({ response, candidate, canonical, fullMessages, publicId, created, routeProtocol, sessionKey, responseRecordId: responseRecord ? canonical.previousResponseId : undefined, conversationId: canonical.conversation });
        }
        let canonicalResponse: CanonicalResponse;
        try {
          const parsed = JSON.parse(await response.text());
          if (!isObject(parsed)) throw new TranslationError("上游响应不是 JSON 对象");
          canonicalResponse = parseInferenceResponse(candidate.targetProtocol, parsed, opaqueSource(candidate.providerId, candidate.targetId));
        } catch (error) {
          return { response: jsonError(routeProtocol, 502, error instanceof TranslationError ? error.message : "上游返回了无效 JSON", "translation_error") };
        }
        await this.commit({ candidate, canonical, fullMessages, response: canonicalResponse, publicId, routeProtocol, sessionKey, responseRecordId: responseRecord ? canonical.previousResponseId : undefined, conversationId: canonical.conversation });
        const events = synthesizeStream(canonicalResponse);
        return { response: new Response(encodeStream(routeProtocol, events, candidate.alias, publicId, created), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } }) };
      }
      let responseBody: JsonObject;
      let canonicalResponse: CanonicalResponse;
      try {
        if (sse) {
          if (!response.body) throw new TranslationError("上游没有返回响应正文");
          const collected = await collectStreamResponse(streamEvents(candidate.targetProtocol, response.body));
          if (!collected.response) throw new TranslationError(collected.error ?? "上游流响应无效");
          canonicalResponse = collected.response;
        } else {
          const parsed = JSON.parse(await response.text());
          if (!isObject(parsed)) throw new TranslationError("上游响应不是 JSON 对象");
          canonicalResponse = parseInferenceResponse(candidate.targetProtocol, parsed, opaqueSource(candidate.providerId, candidate.targetId));
        }
      } catch (error) {
        return { response: jsonError(routeProtocol, 502, error instanceof TranslationError ? error.message : "上游返回了无效 JSON", "translation_error") };
      }
      let publicBody: JsonObject;
      try {
        publicBody = encodeInferenceResponse(routeProtocol, canonicalResponse, entry.alias, publicId, created);
      } catch (error) {
        return { response: jsonError(routeProtocol, 502, error instanceof TranslationError ? error.message : "响应转换失败", "translation_error") };
      }
      await this.commit({ candidate, canonical, fullMessages, response: canonicalResponse, publicId, routeProtocol, sessionKey, responseRecordId: responseRecord ? canonical.previousResponseId : undefined, conversationId: canonical.conversation });
      return { response: Response.json(publicBody, { status: 200, headers: { "cache-control": "no-store" } }) };
    }
    if (request.signal.aborted) return { response: jsonError(routeProtocol, 499, "请求已取消", "cancelled") };
    return { response: jsonError(routeProtocol, lastFailure.status, lastFailure.message, "upstream_failed") };
  }

  private streamingOutcome(input: {
    response: Response; candidate: Candidate; canonical: CanonicalRequest; fullMessages: CanonicalMessage[]; publicId: string; created: number;
    routeProtocol: Protocol; sessionKey: string | null; responseRecordId?: string; conversationId?: string;
  }): { response: Response; done: Promise<void> } {
    const { response, candidate, canonical, fullMessages, publicId, created, routeProtocol, sessionKey, responseRecordId, conversationId } = input;
    const source = streamEvents(candidate.targetProtocol, response.body!);
    const done = Promise.withResolvers<void>();
    const commit = (response: CanonicalResponse) => this.commit({ candidate, canonical, fullMessages, publicId, routeProtocol, sessionKey, responseRecordId, conversationId, response });
    const instrumented = (async function* () {
      let finished = false, errored = false, committed = false;
      const usage = { inputTokens: 0, outputTokens: 0 };
      const parts: CanonicalPart[] = [];
      const tools = new Map<number, Extract<CanonicalPart, { type: "tool_call" }>>();
      try {
        for await (const event of source) {
          if (event.type === "text") {
            const last = parts.at(-1);
            if (last?.type === "text") last.text += event.text; else if (event.text) parts.push({ type: "text", text: event.text });
          } else if (event.type === "reasoning") {
            const last = parts.at(-1);
            if (last?.type === "reasoning") last.text += event.text; else if (event.text) parts.push({ type: "reasoning", text: event.text });
          } else if (event.type === "tool_start") {
            const tool: Extract<CanonicalPart, { type: "tool_call" }> = { type: "tool_call", id: event.id, name: event.name, arguments: "" };
            parts.push(tool); tools.set(event.index, tool);
          } else if (event.type === "tool_args") {
            const tool = tools.get(event.index); if (tool) tool.arguments += event.delta;
          } else if (event.type === "usage") {
            if (event.inputTokens !== undefined) usage.inputTokens = event.inputTokens;
            if (event.outputTokens !== undefined) usage.outputTokens = event.outputTokens;
          } else if (event.type === "finish") {
            finished = true;
            if (!errored && !committed) {
              committed = true;
              await commit({ parts, finishReason: event.reason, usage });
            }
          } else if (event.type === "error") errored = true;
          if (event.type === "finish" || event.type === "error") done.resolve();
          yield event;
          if (event.type === "finish" || event.type === "error") return;
        }
      } catch (error) {
        const event: CanonicalStreamEvent = { type: "error", message: error instanceof TranslationError ? error.message : "上游流转换失败" };
        done.resolve();
        yield event;
      } finally {
        done.resolve();
      }
    })();
    const body = encodeStream(routeProtocol, instrumented, candidate.alias, publicId, created);
    return {
      response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } }),
      done: done.promise,
    };
  }

  private async commit(input: {
    candidate: Candidate; canonical: CanonicalRequest; fullMessages: CanonicalMessage[]; response: CanonicalResponse; publicId: string;
    routeProtocol: Protocol; sessionKey: string | null; responseRecordId?: string; conversationId?: string;
  }) {
    const { candidate, canonical, fullMessages, response, publicId, routeProtocol, sessionKey, conversationId } = input;
    const preferred = this.preferredFrom(candidate);
    const nextMessages = [...fullMessages, responseMessage(response)];
    if (routeProtocol === "responses") {
      await this.putRecord("response", publicId, { model: candidate.alias, protocol: routeProtocol, messages: nextMessages, preferred });
    }
    if (conversationId) {
      await this.putRecord("conversation", conversationId, { model: candidate.alias, protocol: routeProtocol, messages: nextMessages, preferred });
    }
    if (sessionKey) {
      await this.putRecord("session", sessionKey, { preferred });
    }
  }

  async catalogSummary() {
    const catalog = await this.catalog(undefined, true);
    return Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, {
      providers: entry.providers.map((item) => item.provider.id),
      protocols: [...new Set(entry.providers.map((item) => item.provider.protocol))],
      protocol: entry.protocol,
    }]));
  }

  async retire() {
    await this.started.catch(() => {});
  }
}
