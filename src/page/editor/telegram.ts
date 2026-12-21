// Telegram Accounts 页：应用凭据与多账号扫码登录（二维码与两步验证只在当前页面存活，不写入配置或草稿）。
import { defineComponent, onBeforeUnmount, onMounted, reactive, ref, watch, type PropType } from "vue";
import { h } from "./vnode.ts";
import { pageFetch, token, chrome, state, touch, refreshMain, dirtyNow, isObj, reopenPage } from "./runtime.ts";
import { SecretInput } from "./fields.ts";

const L = globalThis.AutocompactLogic;

type TelegramMethod = "status" | "start" | "poll" | "password" | "cancel" | "forget";
type TelegramReply = { state: "starting"; flowId?: string } | { state: "qr"; image: string; expires: number }
  | { state: "empty" | "saved" | "invalid" | "password" | "verifying" | "cancelled" | "expired" } | { state: "failed"; error: string };

async function telegramRequest(method: TelegramMethod, params: PageObject): Promise<TelegramReply> {
  const unavailable = { state: "failed", error: reopenPage } as const;
  if (!token()) return unavailable;
  try {
    const response = await pageFetch(`api/telegram/${method}`, params, { keepalive: method === "cancel" });
    if (response.status === 403 || response.status === 404) return unavailable;
    if (response.status === 410) return { state: "expired" };
    if (response.status === 409 && method === "cancel") return { state: "verifying" };
    const body = await response.json();
    if (response.ok && body.state) return body as TelegramReply;
    return typeof body.error === "string" ? { state: "failed", error: body.error } : unavailable;
  } catch { return unavailable; }
}

interface RowState {
  local: string;
  signingIn: boolean;
  notice: string;
  noticeFailed: boolean;
  panel: { kind: "qr"; image: string; expires: number } | { kind: "password" } | null;
  password: string;
  countdown: string;
}

function blankRow(): RowState {
  return { local: "", signingIn: false, notice: "", noticeFailed: false, panel: null, password: "", countdown: "" };
}

/** 每行的登录状态机（二维码、轮询、取消与清理），与 Vue 渲染状态分离。 */
class TelegramRowController {
  index: number;
  state: RowState = reactive(blankRow()) as RowState;
  version = 0;
  flowId: string | undefined;
  blocked: string | undefined;
  snapshot: "empty" | "saved" | "invalid" | undefined;
  pollTimer: ReturnType<typeof setTimeout> | undefined;
  qrTimer: ReturnType<typeof setTimeout> | undefined;
  image: string | undefined;
  constructor(index: number) { this.index = index; }

  get params() {
    const registry = isObj(state.options.global?.telegramAccounts) ? state.options.global!.telegramAccounts as PageObject : undefined;
    if (!registry) return undefined;
    return { id: (registry.accounts as string[])[this.index], apiId: registry.apiId, apiHash: registry.apiHash };
  }

  passwordEl: HTMLInputElement | undefined;

  clearPanel(): void {
    clearTimeout(this.qrTimer);
    this.qrTimer = undefined;
    // 提交后立即清空口令输入框内容（与旧版一致：DOM 输入框在卸载前就清空）。
    if (this.passwordEl) this.passwordEl.value = "";
    this.passwordEl = undefined;
    this.state.panel = null;
    this.state.password = "";
    this.image = undefined;
  }

  stop(): void {
    this.state.signingIn = false;
    this.version++;
    clearTimeout(this.pollTimer);
    this.clearPanel();
    if (this.flowId) void telegramRequest("cancel", { flowId: this.flowId });
    this.flowId = undefined;
  }

  idle(message = "", failed = false): void {
    this.state.signingIn = false;
    this.clearPanel();
    this.flowId = undefined;
    this.state.local = this.blocked || (this.snapshot === "saved" ? "本机已保存" : this.snapshot === "invalid" ? "本机登录无效" : this.snapshot === "empty" ? "本机未登录" : "状态未知");
    this.state.notice = message;
    this.state.noticeFailed = failed;
  }

  showQr(reply: { image: string; expires: number }): void {
    const expires = reply.expires * 1000;
    if (expires <= Date.now()) { this.clearPanel(); this.state.notice = "正在刷新二维码…"; this.state.noticeFailed = false; return; }
    if (this.image === reply.image) return;
    this.clearPanel();
    this.image = reply.image;
    this.state.panel = { kind: "qr", image: reply.image, expires };
    this.state.notice = "等待扫码";
    this.state.noticeFailed = false;
    const tick = () => {
      const left = expires - Date.now();
      if (left <= 0) { this.clearPanel(); this.state.notice = "正在刷新二维码…"; this.state.noticeFailed = false; this.state.countdown = ""; return; }
      this.state.countdown = `${Math.ceil(left / 1000)} 秒后刷新`;
      this.qrTimer = setTimeout(tick, Math.min(left, 1000));
    };
    tick();
  }

  showPassword(): void {
    if (this.state.panel?.kind === "password") return;
    this.clearPanel();
    this.state.panel = { kind: "password" };
    this.state.notice = "请输入 Telegram 两步验证密码";
    this.state.noticeFailed = false;
  }

  async request(method: TelegramMethod, params?: PageObject): Promise<void> {
    const payload = params ?? this.params;
    if (!payload) return;
    const current = ++this.version;
    clearTimeout(this.pollTimer);
    if (method === "start") {
      this.state.signingIn = true;
      this.state.notice = "正在获取二维码…";
      this.state.noticeFailed = false;
    } else if (method === "cancel" || method === "forget" || method === "status") {
      this.state.notice = "";
      this.state.noticeFailed = false;
      this.state.local = method === "cancel" ? "正在取消…" : method === "forget" ? "正在清除…" : "正在读取本机状态…";
    } else if (method === "password") {
      this.state.notice = "正在验证…";
      this.state.noticeFailed = false;
    }
    const reply = await telegramRequest(method, payload);
    if (current !== this.version) {
      if (method === "start" && reply.state === "starting" && reply.flowId) void telegramRequest("cancel", { flowId: reply.flowId });
      return;
    }
    switch (reply.state) {
      case "empty": case "saved": case "invalid":
        this.snapshot = reply.state;
        return this.idle();
      case "cancelled": return this.idle("已取消");
      case "expired": return this.idle("登录已过期，请重新扫码。", true);
      case "failed":
        if (reply.error === reopenPage) this.snapshot = undefined;
        else if (method === "password") this.stop();
        return this.idle(reply.error, true);
      case "starting":
        if (reply.flowId) this.flowId = reply.flowId;
        this.clearPanel(); this.state.notice = "正在获取二维码…"; this.state.noticeFailed = false;
        break;
      case "qr": this.showQr(reply); break;
      case "password": this.showPassword(); break;
      case "verifying":
        this.clearPanel();
        if (method === "cancel") this.state.local = "正在保存本机登录…";
        this.state.notice = "正在验证…"; this.state.noticeFailed = false;
        break;
    }
    this.pollTimer = setTimeout(() => this.request("poll", { flowId: this.flowId }), 1000);
  }

  pause(): void { if (this.state.signingIn) { this.stop(); this.idle("已取消"); } }

  update(reason: string): void {
    if (this.blocked === reason) return;
    this.stop();
    this.blocked = reason;
    this.snapshot = undefined;
    if (reason) this.idle(); else void this.request("status");
  }

  submitPassword(): void {
    if (!this.state.password) return;
    const value = this.state.password;
    this.clearPanel();
    void this.request("password", { flowId: this.flowId, password: value });
  }
}

const controllers = new Map<number, TelegramRowController>();

export default defineComponent({
  name: "TelegramPage",
  setup() {
    const tick = ref(0);
    const armedKey = ref<string | null>(null);
    const registry = () => (isObj(state.options.global) && isObj(state.options.global.telegramAccounts) ? state.options.global.telegramAccounts as PageObject : undefined);
    const invalid = () => {
      const r = registry();
      return r !== undefined && (!isObj(r) || Object.keys(r).some((key) => !["apiId", "apiHash", "accounts"].includes(key))
        || (r.apiId !== undefined && typeof r.apiId !== "number") || typeof r.apiHash !== "string"
        || !Array.isArray(r.accounts) || !r.accounts.length || !r.accounts.every((id) => typeof id === "string"));
    };
    const set = (path: string[], value: unknown) => { const layer = state.options.global ??= {}; L.setPath(layer, path, value); };

    function controller(index: number): TelegramRowController {
      let c = controllers.get(index);
      if (!c) { c = new TelegramRowController(index); controllers.set(index, c); }
      return c;
    }
    function syncControllers(): void {
      const accounts = registry()?.accounts as string[] | undefined;
      const count = Array.isArray(accounts) ? accounts.length : 0;
      for (const [index, c] of controllers) if (index >= count) { c.stop(); controllers.delete(index); }
      for (let index = 0; index < count; index++) controller(index);
    }
    function updateRows(reason: string): void {
      for (const c of controllers.values()) c.update(reason);
    }
    function unavailable(): string {
      return dirtyNow() || !chrome.revision || state.errors.some((error) => error.scope === "global" && error.field === "telegramAccounts")
        ? "请先保存配置" : token() ? "" : reopenPage;
    }

    // 草稿/校验变化、页面隐藏或消失时，控制行状态（与旧版 shell 行为一致）。
    watch(() => [dirtyNow(), JSON.stringify(state.errors), chrome.revision, token()], () => { updateRows(unavailable()); tick.value++; });
    watch(() => registry()?.accounts, syncControllers, { deep: true });

    function onMagpieHide() { for (const c of controllers.values()) c.pause(); }
    function onVisibility() { if (document.hidden) for (const c of controllers.values()) c.pause(); }
    function onPageHide() { for (const c of controllers.values()) c.stop(); }
    onMounted(() => {
      syncControllers();
      updateRows(unavailable());
      addEventListener("magpie-hide", onMagpieHide);
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("pagehide", onPageHide);
      const pause = () => { for (const c of controllers.values()) c.pause(); };
      const stop = () => { for (const c of controllers.values()) c.stop(); };
      globalThis.AutocompactEditor = { pauseTelegram: pause, stopTelegram: stop };
    });
    onBeforeUnmount(() => {
      for (const c of controllers.values()) c.stop();
      controllers.clear();
      removeEventListener("magpie-hide", onMagpieHide);
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("pagehide", onPageHide);
    });

    const armed = (key: string, label: string, action: () => void) => {
      if (armedKey.value === key) { armedKey.value = null; action(); return; }
      armedKey.value = key;
      setTimeout(() => { if (armedKey.value === key) armedKey.value = null; }, 3000);
    };

    return () => {
      void tick.value;
      const r = registry();
      const accounts = r ? r.accounts as string[] : [];
      const api = r ? h("div", { class: "stack telegram-accounts" },
        h("div", { class: "model-grid" },
          h("label", { class: "inline" }, "API ID", h("input", { type: "number", min: 1, max: 2147483647, step: 1, value: r.apiId ?? "", "aria-label": "API ID",
            onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; set(["telegramAccounts", "apiId"], raw.trim() === "" ? undefined : Number(raw)); touch(); } })),
          h(SecretInput, { label: "API Hash", modelValue: r.apiHash ?? "", onInput: (value: string) => { set(["telegramAccounts", "apiHash"], value); touch(); } })),
        h("p", { class: "hint" }, "从 my.telegram.org 获取应用凭据。JSON 源码含 API Hash，请勿分享。账号 ID 是自定义签到引用名，不是手机号。"),
        h("p", { class: "hint" }, "改名、移除账号或更换应用不会修改 cred 或删除原登录。请先清除本机登录；要撤销远程授权，请在 Telegram 的设备管理中操作。"),
        window.location?.protocol === "http:" ? h("p", { class: "hint warn" }, "当前连接未加密，请仅在可信网络中使用，建议启用 HTTPS。") : null,
        ...accounts.map((accountId, index) => {
          const c = controller(index);
          const s = c.state;
          const saved = s.local === "本机已保存";
          const login = s.signingIn
            ? h("button", { type: "button", class: "secondary small", onClick: () => { c.clearPanel(); if (c.flowId) void c.request("cancel", { flowId: c.flowId }); else { c.stop(); c.idle("已取消"); } } }, "取消登录")
            : h("button", { type: "button", class: "small", disabled: !!c.blocked || !s.local, onClick: () => void c.request("start") }, saved ? "重新扫码" : "扫码登录");
          const clearLogin = !s.signingIn && (saved || s.local === "本机登录无效")
            ? h("button", { type: "button", class: "danger small", "data-armed": armedKey.value === `forget:${index}` ? "1" : undefined,
              onClick: () => armed(`forget:${index}`, "清除本机登录", () => void c.request("forget")) }, armedKey.value === `forget:${index}` ? "再点一次确认" : "清除本机登录") : null;
          const panel = s.panel?.kind === "qr"
            ? [h("img", { src: s.panel.image, alt: "Telegram 登录二维码", width: 240, height: 240 }),
              h("div", { class: "stack" }, h("strong", {}, "Telegram → 设置 → 设备 → 连接桌面设备"), h("p", {}, "用手机扫描二维码，仅授权你信任的服务进程。"),
                h("span", { class: "telegram-countdown" }, s.countdown))]
            : s.panel?.kind === "password" ? [
              h("label", { class: "inline grow" }, "两步验证密码", h("input", { type: "password", autocomplete: "off", spellcheck: "false", "aria-label": "两步验证密码", value: s.password,
                ref: (el: Element | null) => { if (el) c.passwordEl = el as HTMLInputElement; },
                onInput: (e: Event) => { s.password = (e.target as HTMLInputElement).value; tick.value++; },
                onKeydown: (e: KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); c.submitPassword(); tick.value++; } } })),
              h("button", { type: "button", disabled: !s.password, onClick: () => { c.submitPassword(); tick.value++; } }, "提交密码"),
            ] : [];
          return h("div", { class: "model account telegram-account", key: index },
            h("div", { class: "model-toolbar" },
              h("label", { class: "inline grow" }, "账号 ID", h("input", { type: "text", value: accountId, "aria-label": `Telegram 账号 ${index + 1} ID`, placeholder: "personal", autocomplete: "off", spellcheck: "false",
                onInput: (e: Event) => { (r.accounts as string[])[index] = (e.target as HTMLInputElement).value; touch(); } })),
              h("span", { class: `telegram-status ${saved ? "saved" : s.local === "本机登录无效" ? "invalid" : ""}`, "aria-live": "polite" }, s.local),
              h("div", { class: "model-toolbar" }, login, clearLogin),
              h("button", { type: "button", class: "danger small", "data-armed": armedKey.value === `remove:${index}` ? "1" : undefined,
                onClick: () => armed(`remove:${index}`, "移除账号", () => {
                  const nextAccounts = [...accounts]; nextAccounts.splice(index, 1);
                  if (!nextAccounts.length) set(["telegramAccounts"], undefined);
                  else set(["telegramAccounts", "accounts"], nextAccounts);
                  refreshMain();
                }) }, armedKey.value === `remove:${index}` ? "再点一次确认" : "移除账号")),
            h("p", { class: `telegram-notice${s.noticeFailed ? " error-text" : ""}`, "aria-live": "polite" }, s.notice),
            h("div", { class: "telegram-login" }, panel));
        }),
        h("button", { type: "button", class: "ghost", onClick: () => { (r.accounts as string[]).push(""); refreshMain(); touch(); } }, "添加 Telegram 账号")) : h("button", { type: "button", class: "ghost", onClick: () => { set(["telegramAccounts"], { apiHash: "", accounts: [""] }); refreshMain(); touch(); } }, "添加 Telegram 账号");

      const body = invalid()
        ? h("p", { class: "hint warn" }, "配置结构无效。请在 JSON 源码中修正，或重置后重新添加。")
        : api;
      return h("div", null,
        h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "Telegram Accounts"), h("p", { class: "intro" }, "供支持 Telegram 的预设和自定义签到使用的个人账号。所有账号共用一套应用凭据，登录会话只保存在服务本机。"))),
        h("details", { class: "card collapsible", open: true },
          h("summary", {}, h("h3", {}, "应用凭据与账号"), h("p", { class: "card-desc" }, "从 my.telegram.org 获取应用凭据。代理使用服务进程的 ALL_PROXY、HTTPS_PROXY 或 HTTP_PROXY 设置（按此顺序）；修改后需重启服务。")),
          h("div", { class: "field wide stack" },
            h("div", { class: "field-head" }, h("label", {}, "应用凭据与账号"),
              invalid() ? h("button", { type: "button", class: "link", title: "清除此项，恢复继承或默认值", onClick: () => { set(["telegramAccounts"], undefined); refreshMain(); touch(); } }, "重置") : null),
            body)));
    };
  },
});
