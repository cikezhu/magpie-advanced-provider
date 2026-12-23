import { createWafBrowserUserAgent, requestWafHttp } from "./aliyun-waf-http.ts";
import { createAliyunWafDom } from "./aliyun-waf-dom.ts";

export const ACW_XOR_KEY = "3000176000856006061501533003690027800375";
export const ACW_UNSBOX_TABLE = [
  0xf, 0x23, 0x1d, 0x18, 0x21, 0x10, 0x1, 0x26, 0xa, 0x9, 0x13, 0x1f, 0x28,
  0x1b, 0x16, 0x17, 0x19, 0xd, 0x6, 0xb, 0x27, 0x12, 0x14, 0x8, 0xe, 0x15,
  0x20, 0x1a, 0x2, 0x1e, 0x7, 0x4, 0x11, 0x5, 0x3, 0x1c, 0x22, 0x25, 0xc, 0x24,
];

const WAF_COOKIE_NAME = /^(?:acw_|ssxmod_|aliyungf_|_aliyunwaf_)/i;
const WAF_PARAM_NAMES = ["u_aref", "u_asig", "u_atoken", "alichlgref"] as const;

export interface AliyunCaptchaRequestInfo {
  data?: string;
  region?: string;
  sceneId: string;
  token: string;
  traceid: string;
  type?: string;
  userId?: string;
  userUserId?: string;
  refer?: string;
  supportRefererRepair?: string;
  language?: string;
}

export type AliyunWafChallenge =
  | { kind: "acw"; arg1: string }
  | {
    kind: "captcha";
    requestInfo: AliyunCaptchaRequestInfo;
    metaAa: string;
    metaBb: string;
    textarea: string;
    scriptSrc: string;
  };

export interface AliyunWafSolution {
  kind: "acw" | "captcha";
  cookies: Record<string, string>;
  params?: {
    u_atoken?: string;
    u_asig?: string;
    u_aref?: string;
    alichlgref?: string;
  };
}

export type AliyunWafEvent =
  | { stage: "challenge"; url: string; kind: "acw" | "captcha"; attempt: number }
  | { stage: "wait"; url: string }
  | { stage: "solve-start"; url: string; kind: "acw" | "captcha" }
  | { stage: "waf-script"; url: string }
  | { stage: "captcha-sdk"; url: string }
  | { stage: "captcha-instance"; ok: boolean }
  | { stage: "captcha-error"; message: string }
  | { stage: "drag-ready"; elapsedMs: number }
  | { stage: "verify-request"; url: string }
  | { stage: "verified"; certifyId: string; verifyCode?: string; cookies: string[] }
  | { stage: "replay"; url: string; certifyId?: string }
  | { stage: "replay-challenged"; url: string }
  | { stage: "solve-failed"; url: string; message: string };

export interface AliyunWafState {
  origins: Map<string, OriginWafState>;
}

interface OriginWafState {
  cookies: Map<string, string>;
  inflight?: Promise<SolveReplayResult>;
}

interface SolveReplayResult {
  response: Response;
  solution: AliyunWafSolution;
  replayUrl: URL;
  replayInit: WafRequestInit;
}

export type WafRequestInit = RequestInit & {
  protocol?: string;
  tls?: { rejectUnauthorized?: boolean };
};
export type WafFetch = (input: RequestInfo | URL, init?: WafRequestInit) => Response | Promise<Response>;

export interface AliyunWafSolveContext {
  url: string;
  challenge: AliyunWafChallenge;
  responseCookies: Record<string, string>;
  proxy?: string | null;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onEvent?: (event: AliyunWafEvent) => void;
}

export type AliyunWafSolver = (context: AliyunWafSolveContext) => Promise<AliyunWafSolution>;

export interface AliyunWafOptions {
  fetchImpl?: WafFetch;
  solver?: AliyunWafSolver;
  state?: AliyunWafState;
  proxy?: string | null;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxAttempts?: number;
  onEvent?: (event: AliyunWafEvent) => void;
}

export function computeAcwCookie(arg1: string) {
  const unsboxed = ACW_UNSBOX_TABLE.map((index) => arg1[index - 1]).join("");
  let output = "";
  for (let index = 0; index < 40; index += 2) {
    const left = parseInt(unsboxed.slice(index, index + 2), 16);
    const right = parseInt(ACW_XOR_KEY.slice(index, index + 2), 16);
    output += (left ^ right).toString(16).padStart(2, "0");
  }
  return `acw_sc__v2=${output}`;
}

function metaContent(html: string, name: string) {
  const tag = html.match(new RegExp(`<meta[^>]*name=["']${name}["'][^>]*>`, "i"))?.[0];
  return tag?.match(/content=["']([^"']*)["']/i)?.[1] ?? "";
}

function textareaContent(html: string, id: string) {
  return html.match(new RegExp(`<textarea[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)</textarea>`, "i"))?.[1] ?? "";
}

function dynamicWafScript(html: string) {
  for (const match of html.matchAll(/<script[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const source = match[1];
    if (source.startsWith("/") && !source.startsWith("//")) return source;
  }
  return "";
}

export function parseAliyunWafChallenge(html: string): AliyunWafChallenge | null {
  if (!html || html.length > 2 * 1024 * 1024) return null;
  if (html.includes("acw_sc__v2")) {
    const arg1 = html.match(/\barg1\s*[:=]\s*['"]([0-9a-fA-F]{40})['"]/)?.[1];
    if (arg1) return { kind: "acw", arg1 };
  }
  const match = html.match(/var\s+requestInfo\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/textarea>/)
    ?? html.match(/var\s+requestInfo\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!match) return null;
  let requestInfo: AliyunCaptchaRequestInfo;
  try {
    requestInfo = JSON.parse(match[1]) as AliyunCaptchaRequestInfo;
  } catch {
    return null;
  }
  if (!requestInfo || typeof requestInfo !== "object"
    || typeof requestInfo.sceneId !== "string" || typeof requestInfo.token !== "string"
    || typeof requestInfo.traceid !== "string") return null;
  if (!html.includes("aliyun_waf_") && !html.includes("requestInfo")) return null;
  return {
    kind: "captcha",
    requestInfo,
    metaAa: metaContent(html, "aliyun_waf_aa"),
    metaBb: metaContent(html, "aliyun_waf_bb"),
    textarea: textareaContent(html, "aliyun_waf_fa9faf9f45"),
    scriptSrc: dynamicWafScript(html),
  };
}

export function detectAliyunWafChallenge(html: string) {
  return parseAliyunWafChallenge(html) !== null;
}

export function createAliyunWafState(): AliyunWafState {
  return { origins: new Map() };
}

const sharedWafState = createAliyunWafState();

function originState(state: AliyunWafState, origin: string) {
  let value = state.origins.get(origin);
  if (!value) {
    value = { cookies: new Map() };
    state.origins.set(origin, value);
  }
  return value;
}

function cookiePairs(header: string | null | undefined) {
  const result: [string, string][] = [];
  if (!header) return result;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0) result.push([part.slice(0, index).trim(), part.slice(index + 1).trim()]);
  }
  return result;
}

function mergeCookieHeader(base: string | null | undefined, extra: Iterable<[string, string]>) {
  const cookies = new Map<string, string>(cookiePairs(base));
  for (const [name, value] of extra) {
    if (name) cookies.set(name, value);
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function splitSetCookie(value: string | null) {
  if (!value) return [];
  return value.split(/,(?=\s*[^;,=\s]+=)/);
}

function parseResponseCookies(headers: Headers) {
  const result = new Map<string, string>();
  const maybe = headers as Headers & { getSetCookie?: () => string[] };
  const values = typeof maybe.getSetCookie === "function" ? maybe.getSetCookie() : splitSetCookie(headers.get("set-cookie"));
  for (const item of values) {
    const first = item.split(";", 1)[0];
    const index = first.indexOf("=");
    if (index > 0) result.set(first.slice(0, index).trim(), first.slice(index + 1).trim());
  }
  return result;
}

function cacheCookies(target: OriginWafState, cookies: Iterable<[string, string]>) {
  for (const [name, value] of cookies) {
    if (WAF_COOKIE_NAME.test(name)) target.cookies.set(name, value);
  }
}

function withCookies(init: WafRequestInit, cookies: Iterable<[string, string]>): WafRequestInit {
  const entries = [...cookies];
  if (!entries.length) return init;
  const headers = new Headers(init.headers as HeadersInit | undefined);
  headers.set("cookie", mergeCookieHeader(headers.get("cookie"), entries));
  return { ...init, headers };
}

function snapshotBody(body: unknown): { replayable: boolean; value?: BodyInit } {
  if (body === undefined || body === null) return { replayable: true };
  if (typeof body === "string") return { replayable: true, value: body };
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return { replayable: true, value: new URLSearchParams(body) };
  }
  if (body instanceof ArrayBuffer) return { replayable: true, value: body.slice(0) };
  if (ArrayBuffer.isView(body)) {
    const view = body as ArrayBufferView;
    const copy = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    return { replayable: true, value: copy as ArrayBuffer };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) return { replayable: true, value: body };
  if (typeof FormData !== "undefined" && body instanceof FormData) return { replayable: true, value: body };
  return { replayable: false };
}

async function normalizeRequest(input: RequestInfo | URL, init?: WafRequestInit): Promise<{ url: URL; init: WafRequestInit } | null> {
  if (typeof Request !== "undefined" && input instanceof Request) {
    let body = init?.body;
    if (body === undefined && input.body !== null && input.method !== "GET" && input.method !== "HEAD") {
      body = await input.clone().arrayBuffer();
    }
    const headers = init?.headers !== undefined ? init.headers : input.headers;
    return {
      url: new URL(input.url),
      init: {
        ...init,
        method: init?.method ?? input.method,
        headers,
        body,
        redirect: init?.redirect ?? input.redirect,
        signal: init?.signal ?? input.signal,
      },
    };
  }
  try {
    return { url: new URL(String(input)), init: { ...init } };
  } catch {
    return null;
  }
}

function isHtmlResponse(response: Response) {
  const contentType = response.headers.get("content-type") ?? "";
  return /\btext\/html\b/i.test(contentType);
}

function applyWafParams(url: URL, solution: AliyunWafSolution) {
  const replay = new URL(url.href);
  for (const name of WAF_PARAM_NAMES) replay.searchParams.delete(name);
  if (solution.kind === "captcha") {
    const params = solution.params ?? {};
    if (params.u_atoken) replay.searchParams.set("u_atoken", params.u_atoken);
    if (params.u_asig) replay.searchParams.set("u_asig", params.u_asig);
    if (params.u_aref) replay.searchParams.set("u_aref", params.u_aref);
    if (params.alichlgref) replay.searchParams.set("alichlgref", params.alichlgref);
  }
  return replay;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function wait(ms: number, signal?: AbortSignal) {
  if (!signal) return new Promise<void>((resolve) => setTimeout(resolve, ms));
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("WAF 验证已取消"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("WAF 验证已取消"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("WAF 验证已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

function formatUnknown(value: unknown) {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function captchaScriptUrl() {
  const now = new Date();
  const cacheBuster = now.getFullYear() + (now.getMonth() + 1) + now.getDate() + now.getHours();
  return `https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js?t=${cacheBuster}`;
}

function buildDragPath(startX: number, endX: number) {
  const steps = 59;
  const wobble = 1;
  let state = (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const points: [number, number][] = [];
  const baseY = 290;
  for (let index = 1; index <= steps; index++) {
    const progress = index / steps;
    let curve: number;
    if (progress < 0.78) {
      const value = progress / 0.78;
      curve = value * value * value * (value * (value * 6 - 15) + 10) * 0.97;
    } else {
      const value = (progress - 0.78) / 0.22;
      curve = 0.97 + 0.03 * (1 - Math.pow(1 - value, 2.2));
    }
    let x = startX + (endX - startX) * curve;
    if (progress > 0.85) x += (random() - 0.5) * 1.6;
    else x += (random() - 0.5) * 0.8;
    x = Math.max(startX, Math.min(endX, x));
    if (index === steps) x = endX;
    const y = baseY + Math.sin(progress * Math.PI * 3.1) * wobble + (random() - 0.5) * 1.4;
    points.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
  }
  return points;
}

function makeMouse(window: any, type: string, x: number, y: number, movementX: number, movementY: number) {
  const event = new window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    detail: type === "mousedown" || type === "mouseup" ? 1 : 0,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons: type === "mouseup" ? 0 : 1,
  });
  for (const [key, value] of Object.entries({
    isTrusted: true, pageX: x, pageY: y, x, y, offsetX: x, offsetY: y, movementX, movementY, which: 1,
  })) {
    try { Object.defineProperty(event, key, { configurable: true, value }); } catch {}
  }
  return event;
}

function makePointer(window: any, type: string, x: number, y: number, movementX: number, movementY: number) {
  const EventConstructor = window.PointerEvent || window.MouseEvent;
  const event = new EventConstructor(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
  });
  for (const [key, value] of Object.entries({
    isTrusted: true,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    width: 1,
    height: 1,
    pressure: type === "pointerup" ? 0 : 0.5,
    pageX: x,
    pageY: y,
    x,
    y,
    offsetX: x,
    offsetY: y,
    movementX,
    movementY,
    which: 1,
  })) {
    try { Object.defineProperty(event, key, { configurable: true, value }); } catch {}
  }
  return event;
}

async function dragSlider(dom: Awaited<ReturnType<typeof createAliyunWafDom>>, signal: AbortSignal, settled: () => boolean, onEvent?: (event: AliyunWafEvent) => void) {
  const window = dom.window;
  for (let attempt = 0; attempt < 300; attempt++) {
    if (signal.aborted || settled()) return;
    const slider = window.document.querySelector("#aliyunCaptcha-sliding-slider");
    if (slider && window.__feilinReady && Date.now() - window.__feilinReadyAt >= 500) {
      onEvent?.({ stage: "drag-ready", elapsedMs: Date.now() - window.__feilinReadyAt });
      const dispatchMouse = (type: string, x: number, y: number, movementX: number, movementY: number, target = slider) => {
        target.dispatchEvent(makeMouse(window, type, x, y, movementX, movementY));
      };
      const dispatchPointer = (type: string, x: number, y: number, movementX: number, movementY: number, target = slider) => {
        target.dispatchEvent(makePointer(window, type, x, y, movementX, movementY));
      };
      await wait(1050 + Math.floor(Math.random() * 140), signal);
      const startX = 484;
      const startY = 290;
      let previousX = 264;
      let previousY = 410;
      const approachSteps = 13;
      for (let index = 1; index <= approachSteps; index++) {
        if (signal.aborted || settled()) return;
        const progress = index / approachSteps;
        const x = Math.round(264 + (startX - 264) * progress + (Math.random() - 0.5) * 1.8);
        const y = Math.round(410 + (startY - 410) * progress + (Math.random() - 0.5) * 1.8);
        await wait(38 + Math.floor(Math.random() * 32) + (index === 4 ? 35 : 0), signal);
        if (signal.aborted || settled()) return;
        dispatchPointer("pointermove", x, y, x - previousX, y - previousY);
        dispatchMouse("mousemove", x, y, x - previousX, y - previousY);
        previousX = x;
        previousY = y;
      }
      await wait(150 + Math.floor(Math.random() * 40), signal);
      if (signal.aborted || settled()) return;
      dispatchPointer("pointermove", startX, startY, startX - previousX, startY - previousY);
      dispatchMouse("mousemove", startX, startY, startX - previousX, startY - previousY);
      previousX = startX;
      previousY = startY;
      await wait(150 + Math.floor(Math.random() * 35), signal);
      if (signal.aborted || settled()) return;
      dispatchPointer("pointerdown", startX, startY, 0, 0);
      dispatchMouse("mousedown", startX, startY, 0, 0);
      await wait(135 + Math.floor(Math.random() * 25), signal);
      const points = buildDragPath(startX, 764);
      let lastX = startX;
      let lastY = startY;
      for (let index = 0; index < points.length; index++) {
        if (signal.aborted || settled()) return;
        const [x, y] = points[index];
        const delay = 15 + Math.floor(Math.random() * 6) + (Math.random() < 0.25 ? 28 + Math.floor(Math.random() * 18) : 0);
        await wait(delay, signal);
        if (signal.aborted || settled()) return;
        dispatchPointer("pointermove", x, y, x - lastX, y - lastY);
        dispatchMouse("mousemove", x, y, x - lastX, y - lastY);
        lastX = x;
        lastY = y;
        if (dom.hasVerifyRequest()) break;
      }
      await wait(160 + Math.floor(Math.random() * 60), signal);
      if (signal.aborted || settled()) return;
      dispatchPointer("pointerup", lastX, lastY, 0, 0);
      dispatchMouse("mouseup", lastX, lastY, 0, 0);
      return;
    }
    await wait(60, signal);
  }
  throw new Error("WAF 滑块未就绪");
}

export async function solveAliyunWaf(context: AliyunWafSolveContext): Promise<AliyunWafSolution> {
  const { challenge } = context;
  context.onEvent?.({ stage: "solve-start", url: context.url, kind: challenge.kind });
  if (challenge.kind === "acw") {
    const cookie = computeAcwCookie(challenge.arg1);
    const index = cookie.indexOf("=");
    return { kind: "acw", cookies: { [cookie.slice(0, index)]: cookie.slice(index + 1) } };
  }
  const timeout = AbortSignal.timeout(context.timeoutMs ?? 45000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const browserUserAgent = createWafBrowserUserAgent();
  const request = (url: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) =>
    requestWafHttp(url, {
      ...options,
      proxy: context.proxy,
      env: context.env,
      signal: signal,
      timeoutMs: 20000,
    });
  const fetchScript = async (url: string) => {
    const response = await request(url, { headers: { Accept: "*/*", Referer: context.url, "User-Agent": browserUserAgent } });
    if (response.status < 200 || response.status >= 300) throw new Error(`脚本加载失败（HTTP ${response.status}）`);
    return response.body.toString("utf8");
  };

  let settled = false;
  let resolveOutcome!: (value: { certifyId: string; verifyCode?: string }) => void;
  let rejectOutcome!: (reason?: unknown) => void;
  const outcome = new Promise<{ certifyId: string; verifyCode?: string }>((resolve, reject) => {
    resolveOutcome = resolve;
    rejectOutcome = reject;
  });
  const finish = (value: { certifyId: string; verifyCode?: string }) => {
    if (settled) return;
    settled = true;
    resolveOutcome(value);
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    rejectOutcome(error instanceof Error ? error : new Error(formatUnknown(error)));
  };
  const dom = await createAliyunWafDom({
    url: context.url,
    metaAa: challenge.metaAa,
    metaBb: challenge.metaBb,
    textarea: challenge.textarea,
    traceId: challenge.requestInfo.traceid,
    userAgent: browserUserAgent,
    signal,
    request: (url, options) => request(url, {
      method: options?.method,
      headers: { ...(options?.headers ?? {}), "User-Agent": browserUserAgent },
      body: typeof options?.body === "string" ? options.body : undefined,
      signal,
    }),
    fetchScript,
    onVerify: finish,
    onVerifyError: (error) => fail(error),
    onVerifyRequest: () => context.onEvent?.({ stage: "verify-request", url: context.url }),
  });
  try {
    if (!challenge.scriptSrc) throw new Error("WAF 挑战页缺少动态脚本地址");
    const wafUrl = new URL(challenge.scriptSrc, context.url).href;
    context.onEvent?.({ stage: "waf-script", url: wafUrl });
    dom.window.eval(await fetchScript(wafUrl));
    await wait(1500, signal);
    dom.installXhr();
    const sdkUrl = captchaScriptUrl();
    context.onEvent?.({ stage: "captcha-sdk", url: sdkUrl });
    dom.window.eval(await fetchScript(sdkUrl));
    if (typeof dom.window.initAliyunCaptcha !== "function") throw new Error("验证码 SDK 未初始化");
    const info = challenge.requestInfo;
    const initOptions = {
      userId: info.userId,
      userUserId: info.userUserId,
      SceneId: info.sceneId,
      region: info.region,
      UserCertifyId: info.traceid,
      mode: "embed",
      element: "#captcha-element",
      button: "#button",
      slideStyle: { width: 300, height: 40 },
      language: info.language || "cn",
      immediate: true,
      verifyType: "1.0",
      success: () => {},
      fail: (error: unknown) => fail(new Error(`WAF 验证码初始化失败：${formatUnknown(error)}`)),
      onError: (error: unknown) => {
        const message = formatUnknown(error);
        context.onEvent?.({ stage: "captcha-error", message });
        fail(new Error(`WAF 验证码初始化失败：${message}`));
      },
      getInstance: (instance: unknown) => context.onEvent?.({ stage: "captcha-instance", ok: Boolean(instance) }),
    };
    dom.window.initAliyunCaptcha(initOptions).catch((error: unknown) => fail(error));
    dragSlider(dom, signal, () => settled, context.onEvent).catch((error) => {
      if (!settled) fail(error);
    });
    const verified = await raceAbort(outcome, signal);
    const cookies: Record<string, string> = { ...context.responseCookies };
    for (const [name, value] of cookiePairs(dom.window.document.cookie)) cookies[name] = value;
    const params: NonNullable<AliyunWafSolution["params"]> = {
      u_atoken: info.token,
      u_asig: verified.certifyId,
    };
    if (info.refer) params.u_aref = info.refer;
    if (info.supportRefererRepair === "1" && dom.window.document.referrer) params.alichlgref = dom.window.document.referrer;
    context.onEvent?.({
      stage: "verified",
      certifyId: verified.certifyId,
      verifyCode: verified.verifyCode,
      cookies: Object.keys(cookies),
    });
    return { kind: "captcha", cookies, params };
  } finally {
    await dom.close();
  }
}

async function solveAndReplay(params: {
  fetchImpl: WafFetch;
  originState: OriginWafState;
  url: URL;
  baseInit: WafRequestInit;
  snapshot: { replayable: boolean; value?: BodyInit };
  challenge: AliyunWafChallenge;
  challengeCookies: Map<string, string>;
  options: AliyunWafOptions;
}): Promise<SolveReplayResult> {
  const { fetchImpl, originState, url, baseInit, snapshot, challenge, challengeCookies, options } = params;
  cacheCookies(originState, challengeCookies);
  const solver = options.solver ?? solveAliyunWaf;
  const solution = await solver({
    url: url.href,
    challenge,
    responseCookies: Object.fromEntries(challengeCookies),
    proxy: options.proxy,
    env: options.env,
    signal: baseInit.signal ?? undefined,
    timeoutMs: options.timeoutMs,
    onEvent: options.onEvent,
  });
  if (!solution || typeof solution !== "object" || !solution.cookies) throw new Error("WAF 求解结果无效");
  cacheCookies(originState, Object.entries(solution.cookies));
  const replayUrl = applyWafParams(url, solution);
  let replayInit: WafRequestInit = { ...baseInit, body: snapshot.value === undefined ? baseInit.body : snapshot.value };
  replayInit = withCookies(replayInit, challengeCookies);
  replayInit = withCookies(replayInit, Object.entries(solution.cookies));
  replayInit = withCookies(replayInit, originState.cookies);
  if (replayInit.body == null && solution.kind === "captcha"
    && challenge.kind === "captcha" && challenge.requestInfo.type === "POST" && challenge.requestInfo.data) {
    const decoded = Buffer.from(challenge.requestInfo.data, "base64").toString("utf8");
    const headers = new Headers(replayInit.headers as HeadersInit | undefined);
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded");
    replayInit = { ...replayInit, headers, body: decoded };
  }
  options.onEvent?.({ stage: "replay", url: replayUrl.href, certifyId: solution.params?.u_asig });
  const response = await fetchImpl(replayUrl, replayInit);
  cacheCookies(originState, parseResponseCookies(response.headers));
  return { response, solution, replayUrl, replayInit };
}

export async function withAliyunWaf(input: RequestInfo | URL, init?: WafRequestInit, options: AliyunWafOptions = {}): Promise<Response> {
  const fetchImpl = (options.fetchImpl ?? fetch) as WafFetch;
  const state = options.state ?? sharedWafState;
  const maxAttempts = options.maxAttempts ?? 3;
  const normalized = await normalizeRequest(input, init);
  if (!normalized) return fetchImpl(input, init);
  const { url, init: baseInit } = normalized;
  const snapshot = snapshotBody(baseInit.body);
  const origin = originState(state, url.origin);
  let currentUrl = url;
  let currentInit = withCookies(baseInit, origin.cookies);
  let lastResponse: Response | undefined;
  for (let round = 0; round < maxAttempts; round++) {
    const response = await fetchImpl(currentUrl, currentInit);
    if (!isHtmlResponse(response)) {
      if (round > 0) cacheCookies(origin, parseResponseCookies(response.headers));
      return response;
    }
    const html = await response.clone().text().catch(() => "");
    const challenge = parseAliyunWafChallenge(html);
    if (!challenge) return response;
    lastResponse = response;
    if (!snapshot.replayable) return response;
    options.onEvent?.({ stage: "challenge", url: currentUrl.href, kind: challenge.kind, attempt: round + 1 });
    const challengeCookies = parseResponseCookies(response.headers);
    const existing = origin.inflight;
    if (existing) {
      options.onEvent?.({ stage: "wait", url: currentUrl.href });
      try {
        await raceAbort(existing, baseInit.signal ?? undefined);
      } catch {}
      currentUrl = url;
      currentInit = withCookies(baseInit, origin.cookies);
      continue;
    }
    const task = solveAndReplay({ fetchImpl, originState: origin, url, baseInit, snapshot, challenge, challengeCookies, options });
    origin.inflight = task;
    let result: SolveReplayResult;
    try {
      result = await task;
    } catch (error) {
      options.onEvent?.({ stage: "solve-failed", url: url.href, message: errorMessage(error) });
      currentUrl = url;
      currentInit = withCookies(baseInit, origin.cookies);
      continue;
    } finally {
      if (origin.inflight === task) origin.inflight = undefined;
    }
    if (!isHtmlResponse(result.response)) return result.response;
    const replayHtml = await result.response.clone().text().catch(() => "");
    if (!parseAliyunWafChallenge(replayHtml)) return result.response;
    options.onEvent?.({ stage: "replay-challenged", url: result.replayUrl.href });
    lastResponse = result.response;
    currentUrl = url;
    currentInit = withCookies(baseInit, origin.cookies);
  }
  if (lastResponse) return lastResponse;
  return fetchImpl(currentUrl, currentInit);
}

export function createAliyunWafFetch(options: Omit<AliyunWafOptions, "fetchImpl" | "state"> & { state?: AliyunWafState } = {}): WafFetch {
  const state = options.state ?? createAliyunWafState();
  return (input, init) => withAliyunWaf(input, init, { ...options, state });
}
