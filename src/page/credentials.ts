// 账号凭据绑定：签到预设与余额方式决定 cred / balance_key 的输入方式；账号卡片里的签到按钮。
globalThis.AutocompactAccounts = function (deps: PageAccountsDeps): PageAccounts {
  const { L, state, h, fill, field, touch, renderMain, showStatus, secretInput, checkinRows, checkinFlights, checkinResults, pageToken, pageFetch, revision, saving, dirtyNow, renderVersion, uniqueName } = deps;
  const { isObj, clone, getPath, asList } = L;
  const presetTitle = (preset: PagePreset) => `${preset.name}（${preset.description}）`;

  type CredentialSpec = { title: string } & (PagePreset["credential"] | { mode: "none" | "free"; hint?: string });

  const BALANCE_SPECS = {
    openai: { name: "OpenAI style", tag: "可选", summary: "balance_key 可选，留空使用账号 API key 查询。", hint: "留空时使用该账号的 API key 查询余额；仅在余额接口需要专用令牌时填写。" },
    sub2api: { name: "Sub2API style", tag: "可选", summary: "balance_key 可选，留空使用账号 API key 查询。", hint: "留空时使用该账号的 API key（Bearer）查询 usage；仅在需要专用令牌时填写。" },
    newapi: { name: "NewAPI style", tag: "必填", summary: "balance_key 必填系统访问令牌，用户 ID 可选。", hint: "填写系统访问令牌，不要使用模型 key。站点提示 New-Api-User 错误时再填写用户 ID，保存为 JSON 字符串。" },
    anyrouter: { name: "AnyRouter", tag: "必填", summary: "balance_key 必填系统访问令牌，用户 ID 可选。", hint: "填写系统访问令牌，不要使用模型 key。查询时自动获取动态 Cookie，无需填写登录凭据。" },
    none: { name: "不获取", tag: "未使用", summary: "不查询余额，无需填写 balance_key。", hint: "余额查询已关闭，该值暂不使用。" },
  };

  const mergedCheckin = (ctx: PageContext) => L.mergeConfig({ checkin: clone(ctx.inherited.checkin) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;

  function balanceChoice(value: unknown): keyof typeof BALANCE_SPECS | undefined {
    if (typeof value === "boolean") return value ? "openai" : "none";
    if (typeof value === "string" && Object.hasOwn(BALANCE_SPECS, value)) return value as keyof typeof BALANCE_SPECS;
  }

  const customOrLegacy = (value: PageObject) => value?.type === "code" || value?.type === "upload" || value?.type === "module";

  function credSpec(checkin: unknown, preset?: PagePreset): CredentialSpec {
    if (!isObj(checkin)) return { mode: "none", title: "未启用" };
    if (preset) return { ...preset.credential, title: presetTitle(preset) };
    if (customOrLegacy(checkin)) return { mode: "free", title: "自定义签到", hint: "ctx.credential 保留 cred 原文。去除首尾空白后与全局账号 ID 相同，脚本即可使用 ctx.telegram。" };
    return { mode: "free", title: "签到预设" };
  }

  const credSummary = (spec: CredentialSpec) => spec.mode === "none" ? "未启用，无需填写 cred。"
    : `${spec.title}，${spec.mode === "login" ? "cred 填写登录账号和口令。" : spec.mode === "token" ? `cred 填写${spec.label}。`
      : spec.hint ? "账号或池外层的 cred 可填 Telegram 账号 ID，也可按脚本需要填写凭据。" : "请先选择有效预设。"}`;

  function bindingHead(title: string, tag: string, required = false) {
    return h("div", { class: "binding-head" }, h("span", { class: "inline-title" }, title), h("span", { class: `tag${required ? " req" : ""}` }, tag));
  }

  // cred 与 balance_key 一样存储字符串；token 模式直接写原文，login 模式写 {"username","secret"} JSON，free 模式可在两者间切换。

  function credentialBinding(get: () => string | undefined, set: (value?: string) => void, label: string, spec: CredentialSpec, telegramIds?: string[]) {
    if (spec.mode === "none" && get() === undefined) return null;
    const box = h("div", { class: "binding" });
    const loginOf = () => {
      try { const parsed = JSON.parse(get() ?? ""); if (isObj(parsed) && (Object.hasOwn(parsed, "username") || Object.hasOwn(parsed, "secret"))) return parsed; } catch {}
      return undefined;
    };
    const setLogin = (patch: { username?: string; secret?: string }) => set(JSON.stringify({ username: "", secret: "", ...loginOf(), ...patch }));
    const render = () => {
      const value = get(), login = loginOf();
      const mode = spec.mode === "free" ? (login ? "login" : "token") : spec.mode === "login" ? "login" : "token";
      const picker = spec.mode === "free" ? h("select", { "aria-label": `${label} 格式`, onchange(e) {
        if (e.target.value === "login") setLogin({}); else set("");
        render(); touch();
      } }, h("option", { value: "token", selected: !login }, telegramIds ? "令牌 / Cookie / Telegram 账号 ID" : "令牌 / Cookie"), h("option", { value: "login", selected: !!login }, "账号登录")) : null;
      const selected = typeof value === "string" && telegramIds?.includes(value.trim()) ? value.trim() : "";
      const telegram = telegramIds?.length ? h("select", { "aria-label": `${label} 选择 Telegram 账号`, onchange(e) {
        set(e.target.value || undefined);
        render(); touch();
      } }, h("option", { value: "", selected: !selected }, "手动填写"),
      telegramIds.map((id) => h("option", { value: id, selected: id === selected }, id))) : null;
      const body = mode === "login"
        ? h("div", { class: "model-grid", role: "group", "aria-label": spec.mode === "login" ? spec.label : label },
          h("label", { class: "inline" }, `${label} 用户名`, h("input", { type: "text", value: login?.username ?? "", "aria-label": `${label} 用户名`, autocomplete: "off", spellcheck: "false",
            oninput(e) { setLogin({ username: e.target.value }); touch(); } })),
          secretInput(`${label} 登录口令`, login?.secret, (next) => setLogin({ secret: next })))
        : secretInput(label, value, (next) => { set(next); if (telegram) telegram.value = telegramIds?.includes(next.trim()) ? next.trim() : ""; },
          spec.mode === "token" ? { caption: `${label}（${spec.label}）`, placeholder: spec.placeholder } : undefined);
      const warn = spec.mode === "none" ? "签到未启用，该 cred 暂不使用。"
        : spec.mode === "login" && value !== undefined && value !== "" && !login ? "当前 cred 不是账号登录 JSON；填写用户名或口令后将覆盖原值。"
        : spec.mode === "token" && login ? "当前 cred 是账号登录 JSON，与所选预设不匹配；编辑后将替换为令牌。" : null;
      const hint = spec.hint ?? (spec.mode === "token" ? "每个账号单独签到，凭据失效后需手动更新。" : null);
      fill(box, bindingHead(spec.mode === "login" ? "登录凭据 cred" : "签到凭据 cred", spec.title),
        telegram ? h("label", { class: "inline" }, "选择 Telegram 账号", telegram) : null, picker, body,
        warn ? h("p", { class: "hint warn" }, warn) : null, hint ? h("p", { class: "hint" }, hint) : null,
        h("button", { type: "button", class: "link", onclick() { set(undefined); render(); touch(); } }, `清除 ${label}（使用默认凭据）`));
    };
    render();
    return box;
  }

  // balance_key 与 cred 一样存储字符串；只有编辑时才重写 JSON，保留原文和附加元数据。
  // 系统访问令牌支持用户 ID；其他方式保留已有 JSON 字符串中的用户 ID。

  function balanceBinding(read: () => unknown, write: (value?: string) => void, label: string, style: keyof typeof BALANCE_SPECS, note?: string) {
    const unused = style === "none";
    const systemToken = style === "newapi" || style === "anyrouter";
    if (unused && read() === undefined) return null;
    const spec = BALANCE_SPECS[style];
    const box = h("div", { class: "binding" });
    const parsed = () => {
      const value = read();
      if (typeof value !== "string" || !value.trimStart().startsWith("{")) return undefined;
      try { const entry = JSON.parse(value); return isObj(entry) ? entry : undefined; } catch { return undefined; }
    };
    const writeKey = (next: string) => {
      const entry = parsed();
      write(entry ? JSON.stringify({ ...entry, key: next }) : next);
    };
    const writeUserId = (next: string) => {
      const entry = parsed();
      if (!entry && next === "") return;
      const object: PageObject = { ...(entry ?? { key: typeof read() === "string" ? read() : "" }) };
      if (next === "") delete object.user_id; else object.user_id = next;
      write(JSON.stringify(object));
    };
    const render = () => {
      const entry = parsed(), key = entry ? entry.key : read();
      const text = typeof key === "string" ? key : JSON.stringify(key);
      const body = systemToken || entry
        ? h("div", { class: "model-grid" },
          secretInput(label, text, writeKey,
            { caption: `${label}（系统访问令牌）`, placeholder: "系统访问令牌" }),
          h("label", { class: "inline" }, `${label} 用户 ID`, h("input", { type: "text", inputmode: "numeric", pattern: "[0-9]*", value: entry?.user_id ?? "", placeholder: "可选，正整数", "aria-label": `${label} 用户 ID`, autocomplete: "off", spellcheck: "false",
            oninput(e) { writeUserId(e.target.value); touch(); } })))
        : secretInput(label, text, write, { placeholder: "留空使用 API key" });
      const warn = unused ? spec.hint : entry && !systemToken ? "JSON 字符串中的 user_id 仅 NewAPI style 和 AnyRouter 使用。" : null;
      fill(box, bindingHead("余额令牌 balance_key", `${spec.name} · ${spec.tag}`, systemToken), body,
        warn ? h("p", { class: "hint warn" }, warn) : h("p", { class: "hint" }, spec.hint),
        note ? h("p", { class: "hint" }, note) : null,
        h("button", { type: "button", class: "link", onclick() { write(undefined); render(); touch(); } }, systemToken ? `清除 ${label}` : `清除 ${label}（使用默认余额凭据）`));
    };
    render();
    return box;
  }

  // 任意嵌套选项按实际类型编辑；对象键与数组位置不解析为路径，保留自定义字段。

  function valueEditor(read: () => PageObject[string], write: (value: PageObject[string]) => void, label: string): HTMLDivElement {
    const wrap = h("div", { class: "value-editor stack" });
    const kindOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const defaults: PageObject = { string: "", number: 0, boolean: false, null: null, object: {}, array: [] };
    const types = { string: "文本", number: "数值", boolean: "布尔", null: "空值", object: "对象", array: "列表" };
    const render = () => {
      const value = read(), kind = kindOf(value);
      if (kind === "object" || kind === "array") {
        const entries: PagePair[] = kind === "array" ? value.map((item: unknown, index: number) => [String(index), item]) : Object.entries(value);
        const put = (key: string, next: unknown) => {
          const current = read();
          write(kind === "array" ? current.map((item: unknown, index: number) => String(index) === key ? next : item)
            : Object.fromEntries(Object.entries(current).map(([name, item]) => [name, name === key ? next : item])));
        };
        fill(wrap, ...entries.map(([key, item]) => {
          const childLabel = `${label}.${key}`;
          const name = kind === "array" ? h("span", { class: "inline-title grow" }, `第 ${Number(key) + 1} 项`)
            : h("input", { type: "text", value: key, "aria-label": `${childLabel} 名称`, spellcheck: "false", onchange(e) {
              const next = e.target.value;
              if (!next.trim() || (next !== key && Object.hasOwn(read(), next))) { e.target.value = key; showStatus("名称不能为空或重复", "error"); return; }
              write(Object.fromEntries(Object.entries(read()).map(([name, entry]) => [name === key ? next : name, entry]))); render(); touch();
            } });
          const type = h("select", { "aria-label": `${childLabel} 类型`, onchange(e) { put(key, clone(defaults[e.target.value])); render(); touch(); } },
            Object.entries(types).map(([id, text]) => h("option", { value: id, selected: kindOf(item) === id }, text)));
          return h("div", { class: "value-entry stack" }, h("div", { class: "row" }, name, type,
            h("button", { type: "button", class: "icon", "aria-label": `移除 ${childLabel}`, onclick() {
              write(kind === "array" ? read().filter((_: unknown, index: number) => String(index) !== key) : Object.fromEntries(Object.entries(read()).filter(([name]) => name !== key)));
              render(); touch();
            } }, "✕")), valueEditor(() => read()[key], (next) => put(key, next), childLabel));
        }), h("button", { type: "button", class: "ghost", onclick() {
          if (kind === "array") write([...read(), ""]);
          else write({ ...read(), [uniqueName("option", read())]: "" });
          render(); touch();
        } }, kind === "array" ? `添加 ${label} 列表项` : `添加 ${label} 字段`));
      } else if (kind === "boolean") {
        fill(wrap, h("select", { "aria-label": label, onchange(e) { write(e.target.value === "true"); touch(); } },
          h("option", { value: "true", selected: value === true }, "是"), h("option", { value: "false", selected: value === false }, "否")));
      } else if (kind === "null") fill(wrap, h("span", { class: "hint" }, "null"));
      else fill(wrap, h(kind === "string" ? "textarea" : "input", { type: kind === "number" ? "number" : undefined, step: "any", rows: 2,
        value, "aria-label": label, spellcheck: "false", oninput(e) {
          if (kind === "number" && (!e.target.value.trim() || !Number.isFinite(Number(e.target.value)))) return;
          write(kind === "number" ? Number(e.target.value) : e.target.value); touch();
        } }));
    };
    render();
    return wrap;
  }

  function checkinAction(ctx: PageContext, config: PageObject | undefined, index: number, buttons: Set<HTMLButtonElement>) {
    if (!config) return null;
    const providerId = ctx.name!;
    const { keyId, eligible } = L.checkinAccount(config, index);
    const identity = JSON.stringify([providerId, keyId]);
    const output = h("p", { class: "hint", "aria-live": "polite" });
    const button = h("button", { type: "button", class: "secondary small", "aria-label": `账号 ${index + 1} 立即签到`, async onclick() {
      update(dirtyNow());
      if (button.disabled) return;
      checkinFlights.add(identity);
      checkinResults.delete(identity);
      touch();
      try {
        const response = await pageFetch("api/checkin/run", { revision: revision(), providerId, keyId });
        const result: unknown = await response.json();
        if (!response.ok) throw new Error(isObj(result) && typeof result.error === "string" ? result.error : "签到失败，请重试");
        if (!isObj(result) || !["claimed", "done", "ineligible", "inactive", "captcha", "failed"].includes(result.outcome)) throw new Error("签到结果无效");
        const parts = [`结果：${result.outcome}`];
        if (typeof result.message === "string") parts.push(result.message);
        if (typeof result.credit === "number") parts.push(`额度：${result.credit}`);
        if (typeof result.streak === "number") parts.push(`连续签到：${result.streak}`);
        if (typeof result.until === "string") parts.push(`有效期：${result.until}`);
        checkinResults.set(identity, { text: parts.join("；"), failed: result.outcome === "failed" });
      } catch (error) {
        checkinResults.set(identity, { text: `签到失败：${error instanceof Error ? error.message : "无法连接签到服务，请重试"}`, failed: true });
      } finally {
        checkinFlights.delete(identity);
        touch();
      }
    } }, "立即签到");
    function update(dirty: boolean) {
      const running = checkinFlights.has(identity);
      button.disabled = !revision() || !pageToken() || saving() || dirty || running || !eligible;
      button.textContent = running ? "正在签到…" : "立即签到";
      button.title = dirty ? "请先保存配置" : !eligible ? "需要启用供应商、有效签到方式和账号或池外层的 cred" : "";
      const result = checkinResults.get(identity);
      output.textContent = running ? "正在签到…" : result?.text ?? "";
      output.className = result?.failed ? "error-text" : "hint";
    }
    checkinRows.set(button, update);
    buttons.add(button);
    return h("div", { class: "stack" }, h("div", { class: "model-toolbar" }, button), output);
  }

  return { BALANCE_SPECS, balanceChoice, mergedCheckin, customOrLegacy, credSpec, credSummary, credentialBinding, balanceBinding, valueEditor, checkinAction };
};
