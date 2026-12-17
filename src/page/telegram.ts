// Telegram 账号登录：二维码与两步验证只在当前页面存活，不写入配置或草稿。
globalThis.AutocompactTelegram = function (deps: PageTelegramDeps): PageTelegram {
  const { L, state, h, field, secretInput, numberOf, touch, renderMain, pageToken, pageFetch, telegramRows, refreshCredential, reopenPage, armed } = deps;
  const { isObj, clone, getPath, asList } = L;
  const { fill } = globalThis.AutocompactKit;
  type TelegramDraft = Omit<TelegramAccounts, "apiId"> & { apiId?: number };
  type TelegramMethod = "status" | "start" | "poll" | "password" | "cancel" | "forget";
  type TelegramReply = { state: "starting"; flowId?: string } | { state: "qr"; image: string; expires: number }
    | { state: "empty" | "saved" | "invalid" | "password" | "verifying" | "cancelled" | "expired" } | { state: "failed"; error: string };

  async function telegramRequest(method: TelegramMethod, params: PageObject): Promise<TelegramReply> {
    const unavailable = { state: "failed", error: reopenPage } as const;
    if (!pageToken()) return unavailable;
    try {
      const response = await pageFetch(`api/telegram/${method}`, params, { keepalive: method === "cancel" });
      if (response.status === 403 || response.status === 404) return unavailable;
      if (response.status === 410) return { state: "expired" };
      // 写入已开始，不能再取消；继续轮询直到收到最终状态。
      if (response.status === 409 && method === "cancel") return { state: "verifying" };
      const body = await response.json();
      if (response.ok && body.state) return body;
      return typeof body.error === "string" ? { state: "failed", error: body.error } : unavailable;
    } catch { return unavailable; }
  }

  function telegramAccountRow(registry: TelegramDraft, index: number, remove: () => void) {
    const id = h("input", { type: "text", value: registry.accounts[index], "aria-label": `Telegram 账号 ${index + 1} ID`,
      placeholder: "personal", autocomplete: "off", spellcheck: "false", oninput(e) { registry.accounts[index] = e.target.value; refreshCredential(); touch(); } });
    const local = h("span", { class: "telegram-status", "aria-live": "polite" });
    const actions = h("div", { class: "model-toolbar" });
    const panel = h("div", { class: "telegram-login" });
    const notice = h("p", { class: "telegram-notice", "aria-live": "polite" });
    let snapshot: "empty" | "saved" | "invalid" | undefined;
    let version = 0, flowId: string | undefined, blocked: string | undefined;
    let pollTimer: Parameters<typeof clearTimeout>[0], qrTimer: Parameters<typeof clearTimeout>[0];
    let signingIn = false;
    let image: string | undefined, password: HTMLInputElement | undefined;

    function clearPanel() {
      clearTimeout(qrTimer);
      if (password) password.value = "";
      password = undefined;
      image = undefined;
      fill(panel);
    }
    function stop() {
      signingIn = false;
      version++;
      clearTimeout(pollTimer);
      clearPanel();
      if (flowId) void telegramRequest("cancel", { flowId });
      flowId = undefined;
    }
    function idle(message = "", failed = false) {
      signingIn = false;
      clearPanel();
      flowId = undefined;
      local.textContent = blocked || (snapshot === "saved" ? "本机已保存" : snapshot === "invalid" ? "本机登录无效" : snapshot === "empty" ? "本机未登录" : "状态未知");
      local.className = `telegram-status ${snapshot ?? ""}`;
      notice.textContent = message;
      notice.className = `telegram-notice${failed ? " error-text" : ""}`;
      const start = h("button", { type: "button", class: "small", disabled: !!blocked || !snapshot, onclick: () => request("start") }, snapshot === "saved" ? "重新扫码" : "扫码登录");
      fill(actions, start, snapshot === "saved" || snapshot === "invalid" ? armed("清除本机登录", () => request("forget"), "danger small") : null);
    }
    function showQr(reply: Extract<TelegramReply, { state: "qr" }>) {
      const expires = reply.expires * 1000;
      if (expires <= Date.now()) {
        clearPanel();
        notice.textContent = "正在刷新二维码…";
        return;
      }
      if (image === reply.image) return;
      clearPanel();
      image = reply.image;
      const countdown = h("span", { class: "telegram-countdown" });
      fill(panel, h("img", { src: image, alt: "Telegram 登录二维码", width: 240, height: 240 }),
        h("div", { class: "stack" }, h("strong", {}, "Telegram → 设置 → 设备 → 连接桌面设备"),
          h("p", {}, "用手机扫描二维码，仅授权你信任的服务进程。"), countdown));
      notice.textContent = "等待扫码";
      const tick = () => {
        const left = expires - Date.now();
        if (left <= 0) { clearPanel(); notice.textContent = "正在刷新二维码…"; return; }
        countdown.textContent = `${Math.ceil(left / 1000)} 秒后刷新`;
        qrTimer = setTimeout(tick, Math.min(left, 1000));
      };
      tick();
    }
    function showPassword() {
      if (password) return;
      clearPanel();
      const submit = () => {
        if (!password?.value) return;
        const value = password.value;
        clearPanel();
        void request("password", { flowId, password: value });
      };
      const submitButton = h("button", { type: "button", disabled: true, onclick: submit }, "提交密码");
      password = h("input", { type: "password", autocomplete: "off", spellcheck: "false", "aria-label": "两步验证密码",
        oninput(e) { submitButton.disabled = !e.target.value; },
        onkeydown(e) { if ("key" in e && e.key === "Enter") { e.preventDefault(); submit(); } } });
      notice.textContent = "请输入 Telegram 两步验证密码";
      fill(panel, h("label", { class: "inline grow" }, "两步验证密码", password), submitButton);
      password.focus?.();
    }
    async function request(method: TelegramMethod, params: PageObject = { id: registry.accounts[index], apiId: registry.apiId, apiHash: registry.apiHash }) {
      const current = ++version;
      clearTimeout(pollTimer);
      if (method === "start") {
        signingIn = true;
        notice.className = "telegram-notice";
        notice.textContent = "正在获取二维码…";
        fill(actions, h("button", { type: "button", class: "secondary small", onclick() {
          clearPanel();
          if (flowId) void request("cancel", { flowId });
          else { stop(); idle("已取消"); }
        } }, "取消登录"));
      } else if (method === "cancel" || method === "forget" || method === "status") {
        fill(actions);
        notice.textContent = "";
        local.textContent = method === "cancel" ? "正在取消…" : method === "forget" ? "正在清除…" : "正在读取本机状态…";
      } else if (method === "password") notice.textContent = "正在验证…";
      const reply = await telegramRequest(method, params);
      if (current !== version) {
        if (method === "start" && reply.state === "starting" && reply.flowId) void telegramRequest("cancel", { flowId: reply.flowId });
        return;
      }
      switch (reply.state) {
        case "empty": case "saved": case "invalid":
          snapshot = reply.state;
          return idle();
        case "cancelled": return idle("已取消");
        case "expired": return idle("登录已过期，请重新扫码。", true);
        case "failed":
          if (reply.error === reopenPage) snapshot = undefined;
          else if (method === "password") stop();
          return idle(reply.error, true);
        case "starting":
          if (reply.flowId) flowId = reply.flowId;
          clearPanel(); notice.textContent = "正在获取二维码…";
          break;
        case "qr": showQr(reply); break;
        case "password": showPassword(); break;
        case "verifying":
          clearPanel();
          if (method === "cancel") local.textContent = "正在保存本机登录…";
          notice.textContent = "正在验证…";
          break;
      }
      pollTimer = setTimeout(() => request("poll", { flowId }), 1000);
    }
    telegramRows.push({
      stop,
      pause() { if (signingIn) { stop(); idle("已取消"); } },
      update(reason) {
        if (blocked === reason) return;
        stop();
        blocked = reason;
        snapshot = undefined;
        if (reason) idle(); else void request("status");
      },
    });
    return h("div", { class: "model account telegram-account" },
      h("div", { class: "model-toolbar" }, h("label", { class: "inline grow" }, "账号 ID", id), local, actions, armed("移除账号", remove, "danger small")),
      notice, panel);
  }

  function telegramAccountsField(ctx: PageContext, def: PageField) {
    const registry: TelegramDraft | undefined = ctx.layer.telegramAccounts;
    if (registry !== undefined && (!isObj(registry) || Object.keys(registry).some((key) => !["apiId", "apiHash", "accounts"].includes(key))
      || (registry.apiId !== undefined && typeof registry.apiId !== "number") || typeof registry.apiHash !== "string"
      || !Array.isArray(registry.accounts) || !registry.accounts.length || !registry.accounts.every((id) => typeof id === "string"))) {
      return field(ctx, def, h("p", { class: "hint warn" }, "配置结构无效。请在 JSON 源码中修正，或重置后重新添加。"));
    }
    const add = h("button", { type: "button", class: "ghost", onclick() {
      if (registry) registry.accounts.push("");
      else ctx.set(def.path, { apiHash: "", accounts: [""] });
      renderMain(); touch();
    } }, "添加 Telegram 账号");
    const body = registry ? h("div", { class: "stack telegram-accounts" },
      h("div", { class: "model-grid" }, h("label", { class: "inline" }, "API ID", h("input", { type: "number", min: 1, max: 2147483647, step: 1,
        value: registry.apiId ?? "", "aria-label": "API ID", oninput(e) { ctx.set([...def.path, "apiId"], numberOf(e.target)); refreshCredential(); touch(); } })),
      secretInput("API Hash", registry.apiHash, (hash) => { registry.apiHash = hash; refreshCredential(); })),
      h("p", { class: "hint" }, "从 my.telegram.org 获取应用凭据。JSON 源码含 API Hash，请勿分享。账号 ID 是自定义签到引用名，不是手机号。"),
      h("p", { class: "hint" }, "改名、移除账号或更换应用不会修改 cred 或删除原登录。请先清除本机登录；要撤销远程授权，请在 Telegram 的设备管理中操作。"),
      window.location?.protocol === "http:" ? h("p", { class: "hint warn" }, "当前连接未加密，请仅在可信网络中使用，建议启用 HTTPS。") : null,
      registry.accounts.map((_, index) => telegramAccountRow(registry, index, () => {
        registry.accounts.splice(index, 1);
        if (!registry.accounts.length) ctx.set(def.path, undefined);
        renderMain(); touch();
      })), add) : add;
    return field(ctx, { ...def, noReset: true }, body);
  }

  return { telegramAccountsField };
};
