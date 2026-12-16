(async function init() {
  const L = globalThis.AutocompactLogic;
  const { ID_RE, isObj, clone, getPath, setPath, renameKey, asList, mergedFor, validateAll } = L;

  type PageElements = { sidebar: HTMLElement; main: HTMLElement; status: HTMLOutputElement; save: HTMLButtonElement; revert: HTMLButtonElement; migrate: HTMLButtonElement };
  const $ = <K extends keyof PageElements>(id: K) => document.getElementById(id) as PageElements[K];
  const sidebar = $("sidebar"), main = $("main"), status = $("status"), saveButton = $("save"), revertButton = $("revert"), migrateButton = $("migrate");

  function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: PageAttrs<HTMLElementTagNameMap[K]>, ...kids: PageChild[]) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs ?? {})) {
      if (value == null || value === false) continue;
      if (key === "class") el.className = value as string;
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), value as EventListener);
      else if (["value", "checked", "disabled", "selected"].includes(key)) (el as HTMLElement & Record<string, unknown>)[key] = value;
      else el.setAttribute(key, value === true ? "" : value as string);
    }
    const add = (kid: PageChild) => {
      if (kid == null || kid === false) return;
      if (Array.isArray(kid)) kid.forEach(add);
      else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    };
    kids.forEach(add);
    return el;
  }

  // 原生 replaceChildren 会把 null / false 当作文本 "null" 插入，这里先展平并过滤。
  function fill(el: HTMLElement, ...kids: PageChild[]) {
    el.replaceChildren(...(kids as unknown[]).flat(Infinity).filter((kid): kid is Node | string => kid != null && kid !== false));
  }

  const state: PageState = { options: {}, saved: "", sel: { kind: "global" }, errors: [], jsonText: "", open: new Map() };
  let discoveredCatalog: Record<string, { providers: string[]; protocols: string[] }> = {};
  const stash = new WeakMap<PageObject, PageDraft>();
  let errorSlots = new Map<string, HTMLSpanElement>();
  let renderVersion = 0;
  let revision: string | undefined;
  let saving = false;
  let pendingSync = false;
  const checkinRows = new Map<HTMLButtonElement, (dirty: boolean) => void>();
  const checkinFlights = new Set<string>();
  const checkinResults = new Map<string, { text: string; failed: boolean }>();
  const notices = h("div", { class: "stack config-notices" });
  const portWarning = "pagePort 仅用于启动服务和连接插件，未写入私有配置。";

  function collapsibleCard(key: string, title: string, desc: string | undefined, content: PageChild, options: { id?: string; open?: boolean; summary?: PageChild } = {}) {
    const open = state.open.has(key) ? state.open.get(key) : options.open ?? true;
    return h("details", { class: "card collapsible", ...(options.id ? { id: options.id } : {}), open, ontoggle(e) { state.open.set(key, e.target.open); } },
      options.summary ?? h("summary", {}, h("h3", {}, title), desc ? h("p", { class: "card-desc" }, desc) : null), content);
  }

  function renderNotices() {
    const legacyLayers = [
      ["全局", state.options.global] as const,
      ...Object.entries(isObj(state.options.templates) ? state.options.templates : {}).map(([name, layer]) => [`模板 ${name}`, layer] as const),
      ...Object.entries(isObj(state.options.providers) ? state.options.providers : {}).map(([name, layer]) => [`供应商 ${name}`, layer] as const),
    ].filter(([, layer]) => isObj(layer) && layer.enableWebSocket === true).map(([name]) => name);
    fill(notices,
      Object.hasOwn(state.options, "pagePort") ? h("p", { class: "hint warn" }, portWarning) : null,
      legacyLayers.length ? h("p", { class: "hint warn" }, `WebSocket 已停用，使用 HTTP/SSE。配置位置：${legacyLayers.join("、")}。`) : null,
      !Object.keys(isObj(state.options.providers) ? state.options.providers : {}).length ? h("p", { class: "hint" }, "可在 JSON 源码中粘贴原配置并保存。") : null,
      h("p", { class: "hint" }, "旧 Magpie 配置和凭据需自行清理。"));
  }

  function showStatus(message: string, kind = "") {
    status.textContent = message;
    status.className = kind;
  }

  // ---------- 选中项与图层 ----------
  const scopeOf = (sel: PageSelection): PageScope => (sel.kind === "global" || sel.kind === "routes" || sel.kind === "telegram" ? "global" : sel.kind === "template" ? `template:${sel.name}` : sel.kind === "provider" ? `provider:${sel.name}` : "root");
  function layerOf(sel: PageSelection) {
    const o = state.options;
    if (sel.kind === "global" || sel.kind === "telegram") return (o.global ??= {});
    if (sel.kind === "template") return o.templates?.[sel.name];
    if (sel.kind === "provider") return o.providers?.[sel.name];
    return undefined;
  }
  function ensureSelection() {
    if (state.sel.kind !== "json" && state.sel.kind !== "routes" && state.sel.kind !== "telegram" && !layerOf(state.sel)) state.sel = { kind: "global" };
  }

  // ---------- 变更与校验 ----------
  function touch() {
    state.errors = validateAll(state.options);
    for (const [key, slot] of errorSlots) {
      const found = state.errors.filter((e) => e.scope === scopeOf(state.sel) && (e.field === key || e.field.startsWith(`${key}.`)));
      const messages = found.map((e) => e.message);
      slot.textContent = messages.join("；");
      slot.parentElement?.classList.toggle("invalid", messages.length > 0);
    }
    renderSidebar();
    const dirty = dirtyNow();
    if (telegramRows.length) {
      const unavailable = dirty || !revision || state.errors.some((error) => error.scope === "global" && error.field === "telegramAccounts")
        ? "请先保存配置" : pageToken ? "" : reopenPage;
      for (const row of telegramRows) row.update(unavailable);
    }
    for (const update of checkinRows.values()) update(dirty);
    saveButton.disabled = !revision || saving || (!dirty && !pendingSync);
    saveButton.textContent = pendingSync ? "重试宿主同步" : "保存";
    revertButton.disabled = !revision || !dirty;
    migrateButton.hidden = !L.hasLegacyCheckinCredentials(state.options);
    migrateButton.disabled = !revision || saving || migrateButton.hidden;
    renderNotices();
    if (!dirty && !pendingSync && status.className === "") showStatus("");
  }
  const dirtyNow = () => {
    if (!revision) return false;
    let draft = state.options;
    if (state.sel.kind === "json") {
      try { draft = JSON.parse(state.jsonText); } catch { return true; }
      if (!isObj(draft)) return true;
    }
    return Object.hasOwn(draft, "pagePort") || JSON.stringify(pruned(draft)) !== state.saved;
  };
  const pruned = L.pruned;
  const errorsFor = (scope: PageScope) => state.errors.filter((e) => e.scope === scope);

  // ---------- 侧边栏 ----------
  function renderSidebar() {
    const o = state.options;
    const item = (sel: PageSelection, label: string, extra: { dot?: boolean; off?: boolean; tag?: string; scope?: PageScope } = {}) => {
      const active = state.sel.kind === sel.kind && state.sel.name === sel.name;
      const count = sel.kind === "json" ? 0 : errorsFor(extra.scope ?? scopeOf(sel)).length;
      return h("button", { type: "button", class: `nav-item${active ? " active" : ""}${extra.off ? " off" : ""}`, onclick: () => select(sel) },
        extra.dot !== undefined ? h("span", { class: `dot${extra.dot ? " on" : ""}`, "aria-hidden": "true" }) : null,
        h("span", { class: "nav-label" }, label),
        extra.tag ? h("span", { class: "tag" }, extra.tag) : null,
        count ? h("span", { class: "badge", title: `${count} 个问题` }, count) : null);
    };
    const templates = Object.keys(isObj(o.templates) ? o.templates : {});
    const providers = Object.entries(isObj(o.providers) ? o.providers : {});
    fill(sidebar,
      item({ kind: "global" }, "全局设置"),
      item({ kind: "routes" }, "路由管理"),
      item({ kind: "telegram" }, "Telegram Accounts", { scope: "global", tag: isObj(state.options.global?.telegramAccounts) ? "已配置" : undefined }),
      h("div", { class: "nav-head" }, h("span", {}, "模板"), h("button", { type: "button", class: "mini", title: "新建模板", onclick: addTemplate }, "＋")),
      ...templates.map((name) => item({ kind: "template", name }, name)),
      templates.length ? null : h("p", { class: "nav-empty" }, "暂无模板"),
      h("div", { class: "nav-head" }, h("span", {}, `供应商 ${providers.length}/${L.MAX_PROVIDERS}`), h("button", { type: "button", class: "mini", title: "新建供应商", onclick: addProvider }, "＋")),
      ...providers.map(([id, cfg]) => item({ kind: "provider", name: id }, (isObj(cfg) && cfg.name) || id,
        { dot: isObj(cfg) && cfg.enabled !== false, off: isObj(cfg) && cfg.enabled === false, tag: isObj(cfg) ? cfg.protocol : undefined })),
      providers.length ? null : h("p", { class: "nav-empty" }, "暂无供应商，点击 ＋ 新建"),
      h("div", { class: "nav-head" }, h("span", {}, "高级")),
      item({ kind: "json" }, "JSON 源码"));
  }

  function select(sel: PageSelection) {
    if (state.sel.kind === "json" && sel.kind !== "json" && !applyJson()) return;
    state.sel = sel;
    if (sel.kind === "json") state.jsonText = JSON.stringify(state.options, null, 2);
    renderMain();
    touch();
    if (sel.kind === "routes") void refreshDiscovered();
    main.scrollTop = 0; window.scrollTo(0, 0);
  }

  // ---------- 新建 / 删除 / 重命名 ----------
  function uniqueName(base: string, taken: object) {
    if (!Object.hasOwn(taken, base)) return base;
    for (let i = 2; ; i++) if (!Object.hasOwn(taken, `${base}-${i}`)) return `${base}-${i}`;
  }
  function addTemplate() {
    state.options.templates = isObj(state.options.templates) ? state.options.templates : {};
    const name = uniqueName("template", state.options.templates);
    state.options.templates[name] = {};
    select({ kind: "template", name });
  }
  function addProvider() {
    state.options.providers = isObj(state.options.providers) ? state.options.providers : {};
    if (Object.keys(state.options.providers).length >= L.MAX_PROVIDERS) return showStatus(`最多支持 ${L.MAX_PROVIDERS} 个供应商`, "error");
    const id = uniqueName("provider", state.options.providers);
    state.options.providers[id] = { name: "新供应商", protocol: "responses" };
    select({ kind: "provider", name: id });
  }
  function duplicateProvider(id: string) {
    const providers = state.options.providers!;
    const id2 = uniqueName(`${id}-copy`, providers);
    providers[id2] = clone(providers[id]);
    select({ kind: "provider", name: id2 });
  }
  function removeEntry(kind: PageEntryKind, name: string) {
    if (kind === "provider") {
      delete state.options.providers![name];
      for (const cfg of Object.values(state.options.providers!)) if (isObj(cfg?.summary) && cfg.summary.provider === name) delete cfg.summary.provider;
    } else {
      delete state.options.templates![name];
      for (const cfg of Object.values(state.options.providers ?? {})) if (Array.isArray(cfg?.templates)) {
        cfg.templates = cfg.templates.filter((t) => t !== name);
        if (!cfg.templates.length) delete cfg.templates;
      }
    }
    select({ kind: "global" });
  }
  function renameEntry(kind: PageEntryKind, from: string, to: string, input: HTMLInputElement) {
    to = to.trim();
    const bucket = (kind === "provider" ? state.options.providers : state.options.templates)!;
    if (to === from) return;
    if (!to || (kind === "provider" && !ID_RE.test(to)) || Object.hasOwn(bucket, to)) {
      input.value = from;
      showStatus(!to ? "名称不能为空" : Object.hasOwn(bucket, to) ? `“${to}” 已存在` : "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头", "error");
      return;
    }
    renameKey(bucket, from, to);
    for (const cfg of Object.values(state.options.providers ?? {})) {
      if (kind === "template" && Array.isArray(cfg?.templates)) cfg.templates = cfg.templates.map((t) => (t === from ? to : t));
      if (kind === "provider" && isObj(cfg?.summary) && cfg.summary.provider === from) cfg.summary.provider = to;
    }
    state.sel = { kind, name: to };
    showStatus("");
    renderMain(); touch();
  }
  // 破坏性操作需要再点一次确认。
  function armed(label: string, action: () => void, className = "danger") {
    let timer: Parameters<typeof clearTimeout>[0];
    const button = h("button", { type: "button", class: className, onclick() {
      if (button.dataset.armed) { clearTimeout(timer); action(); return; }
      button.dataset.armed = "1"; button.textContent = "再点一次确认";
      timer = setTimeout(() => { delete button.dataset.armed; button.textContent = label; }, 3000);
    } }, label);
    return button;
  }

  // ---------- 字段控件 ----------
  type SimpleField = PageField & {
    placeholder?: string;
    def?: string | number | boolean;
    rows?: number;
    min?: number;
    max?: number;
  } & ({ type: "text" | "cron" | "textarea" | "int" | "ratio" | "balance" | "providerRef" }
    | { type: "bool"; rerender?: boolean }
    | { type: "select"; options: string[]; rerender?: boolean });
  type FormField = SimpleField | (PageField & PageListField & { type: "urls" })
    | (PageField & { type: "templates" | "headers" | "checkin" | "telegramAccounts" | "keyConfig" | "models" | "prompt" });
  interface Section { title: string; desc: string; fields: FormField[]; collapsed?: boolean; note?: string }
  const numberOf = (input: HTMLInputElement) => (input.value.trim() === "" ? undefined : Number(input.value));
  const textOf = (input: HTMLInputElement | HTMLTextAreaElement) => (input.value === "" ? undefined : input.value);

  function field(ctx: PageContext, def: PageField, control: HTMLElement | null) {
    const key = def.path.join(".");
    const slot = h("span", { class: "error-text", role: "alert" });
    errorSlots.set(key, slot);
    const own = def.own ?? getPath(ctx.layer, def.path) !== undefined;
    const reset = own && !def.noReset
      ? h("button", { type: "button", class: "link", title: "清除此项，恢复继承或默认值", onclick() { ctx.set(def.path, undefined); renderMain(); touch(); } }, "重置")
      : null;
    return h("div", { class: `field${def.wide ? " wide" : ""}${def.disabled ? " disabled" : ""}` },
      h("div", { class: "field-head" }, h("label", {}, def.label), reset),
      control,
      def.hint ? h("p", { class: "hint" }, def.hint) : null,
      slot);
  }

  function inheritedText(ctx: PageContext, path: string[]) {
    const value = getPath(ctx.inherited, path);
    return value === undefined ? undefined : value;
  }

  const isInheritedScope = (ctx: PageContext) => ctx.kind !== "global";
  const effectiveInherited = (ctx: PageContext, def: SimpleField) => {
    const value = inheritedText(ctx, def.path);
    return value === undefined ? def.def : value;
  };
  const inheritLabel = (ctx: PageContext, def: SimpleField, value = effectiveInherited(ctx, def)) => {
    const shown = value === undefined ? "未设置" : typeof value === "object" ? "已配置" : String(value);
    return isInheritedScope(ctx) ? `继承（${shown}）` : `默认（${shown}）`;
  };

  function control(ctx: PageContext, def: SimpleField) {
    const value = getPath(ctx.layer, def.path);
    const inherit = effectiveInherited(ctx, def);
    const placeholder = def.placeholder ?? (inherit === undefined || typeof inherit === "object" ? inheritLabel(ctx, def) : (isInheritedScope(ctx) ? "继承：" : "默认：") + inherit);
    const commit = (v: unknown) => { ctx.set(def.path, v); touch(); };
    switch (def.type) {
      case "text":
        return h("input", { type: "text", value: value ?? "", placeholder, spellcheck: "false", oninput: (e) => commit(textOf(e.target)) });
      case "cron":
        return cronEditor(value, inherit, placeholder, commit);
      case "textarea":
        return h("textarea", { rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", oninput: (e) => commit(textOf(e.target)) });
      case "int": case "ratio":
        return h("input", { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1", oninput: (e) => commit(numberOf(e.target)) });
      case "bool": {
        const current = value === undefined ? "" : String(value);
        const inheritedBool = inherit === undefined ? def.def : inherit;
        const base = inheritLabel(ctx, def, inheritedBool).replace(String(inheritedBool), inheritedBool ? "开启" : "关闭");
        return h("select", { "aria-label": def.label, onchange(e) {
          ctx.set(def.path, e.target.value === "" ? undefined : e.target.value === "true");
          if (def.rerender) renderMain();
          touch();
        } },
          h("option", { value: "", selected: current === "" }, base),
          h("option", { value: "true", selected: current === "true" }, "开启"),
          h("option", { value: "false", selected: current === "false" }, "关闭"));
      }
      case "select":
        return h("select", { onchange: (e) => { commit(e.target.value === "" ? undefined : e.target.value); if (def.rerender) renderMain(); } },
          h("option", { value: "", selected: value === undefined }, inheritLabel(ctx, def, inherit)),
          def.options.map((o) => h("option", { value: o, selected: value === o }, o)));
      case "balance": {
        const inheritedBalance = balanceChoice(inherit);
        const display = inheritedBalance ? BALANCE_SPECS[inheritedBalance].name : "无效配置";
        const current = value === undefined ? "" : balanceChoice(value) ?? "__invalid_balance__";
        const balanceLabel = isInheritedScope(ctx) ? `继承（${display}）` : `默认（${display}）`;
        return h("select", { "aria-label": def.label, onchange: (e) => {
          if (e.target.value === "__invalid_balance__") return;
          commit(e.target.value === "" ? undefined : e.target.value);
          renderMain(); touch();
        } },
          h("option", { value: "", selected: current === "" }, balanceLabel),
          Object.entries(BALANCE_SPECS).map(([value, spec]) => h("option", { value, selected: current === value }, spec.name)),
          current === "__invalid_balance__" ? h("option", { value: "__invalid_balance__", selected: true }, `无效配置（${String(value)}）`) : null);
      }
      case "providerRef": {
        const ids = Object.entries(state.options.providers ?? {}).filter(([id, c]) => id !== ctx.name && isObj(c) && c.enabled !== false).map(([id]) => id);
        const inherited = getPath(ctx.inherited, def.path);
        const stale = value !== undefined && !ids.includes(value);
        const ownLabel = isInheritedScope(ctx) ? `继承（${inherited ?? "当前供应商本身"}）` : "默认（当前供应商本身）";
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value) },
          h("option", { value: "", selected: value === undefined }, ownLabel),
          stale ? h("option", { value, selected: true }, `${value}（不可用）`) : null,
          ids.map((id) => h("option", { value: id, selected: value === id }, id)));
      }
      default: throw new Error(`未知字段类型 ${(def as SimpleField).type}`);
    }
  }

  const simple = (ctx: PageContext, def: SimpleField) => field(ctx, def, control(ctx, def));

  function cronEditor(value: string | undefined, inherit: string, placeholder: string, commit: (value?: string) => void) {
    const units = [
      { name: "分钟", start: 0, count: 60, every: "每分钟" },
      { name: "小时", start: 0, count: 24, every: "每小时" },
      { name: "日期", start: 1, count: 31, every: "不限" },
      { name: "月份", start: 1, count: 12, every: "每月" },
      { name: "星期", start: 0, count: 7, every: "不限" },
    ];
    const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const label = (index: number, n: number) => index === 4 ? weekday[n] : String(n).padStart(2, "0");
    const input = h("input", { type: "text", class: "mono", "aria-label": "签到 Cron", spellcheck: "false", value: value ?? "", placeholder,
      oninput: () => update(textOf(input)) });
    const panel = h("div", { class: "cron-panel" });
    const note = h("p", { class: "hint" });
    let schedule = L.checkinCron.parse(value === undefined ? inherit : value);
    let active = -1;
    let choices: HTMLButtonElement[] = [];
    let step: HTMLSelectElement | undefined;
    const summaries = units.map((_, i) => h("strong", { id: `cron-value-${i}` }));
    const tabs = units.map(({ name }, i) => h("button", { type: "button", "aria-label": `编辑${name}`, "aria-describedby": `cron-value-${i}`, onclick() {
      active = active === i ? -1 : i;
      if (active !== -1) openPanel(active);
      sync();
    } }, name, summaries[i]));
    const graphic = h("div", { class: "cron-graphic" }, h("div", { class: "cron-fields" }, tabs), panel, note);

    function update(next?: string) {
      schedule = L.checkinCron.parse(next === undefined ? inherit : next);
      sync();
      commit(next);
    }
    function replace(part: string) {
      const fields = schedule!.fields;
      if (fields[active] === part) return;
      fields[active] = part;
      input.value = fields.join(" ");
      update(input.value);
    }
    function openPanel(index: number) {
      const { name, start, count } = units[index];
      const shortcut = (title: string, part: string) => h("button", { type: "button", class: "secondary small", onclick: () => replace(part) }, title);
      step = index === 4 ? undefined : h("select", { "aria-label": `${name}步长`, onchange(e) { replace(`*/${e.target.value}`); } },
        h("option", { value: "", disabled: true }, "选择步长"),
        Array.from({ length: count - 2 }, (_, i) => h("option", { value: i + 2 }, `每 ${i + 2} ${["分钟", "小时", "天", "个月"][index]}`)));
      choices = Array.from({ length: count }, (_, i) => {
        const n = start + i;
        return h("button", { type: "button", "aria-label": `${name} ${label(index, n)}`, onclick() {
          const { fields, values } = schedule!;
          const selected = new Set(fields[index] === "*" ? [] : values[index]);
          if (!selected.delete(n)) selected.add(n);
          replace(selected.size ? [...selected].sort((a, b) => a - b).join(",") : "*");
        } }, label(index, n));
      });
      fill(panel, h("div", { class: "cron-tools" }, shortcut("不限", "*"), step,
        index === 4 ? [shortcut("周一至周五", "1-5"), shortcut("周末", "0,6")] : null,
        h("span", { class: "hint" }, "可多选，取消最后一项恢复不限")),
        h("div", { class: `cron-values cron-values-${index}`, role: "group", "aria-label": name }, choices));
    }
    function sync() {
      graphic.hidden = !schedule;
      if (!schedule) return;
      const { fields, values, both } = schedule;
      units.forEach(({ every }, i) => {
        const part = fields[i];
        let summary = part;
        if (part === "*") summary = every;
        else if (values[i].size === 1) summary = label(i, values[i].values().next().value!);
        else if (i === 4 && part === "1-5") summary = "周一至五";
        else if (i === 4 && part === "0,6") summary = "周末";
        else if (part.length > 6) summary = `${values[i].size} 项`;
        summaries[i].textContent = summary;
        tabs[i].setAttribute("aria-expanded", String(i === active));
        tabs[i].setAttribute("title", part);
      });
      note.textContent = fields[2] !== "*" && fields[4] !== "*" ? (both ? "日期和星期需同时匹配。" : "日期和星期匹配任一项即可。") : "";
      panel.hidden = active === -1;
      if (active === -1) return;
      const part = fields[active];
      if (step) {
        const stride = part.startsWith("*/") ? Number(part.slice(2)) : 0;
        step.value = stride > 1 && stride < units[active].count ? String(stride) : "";
      }
      choices.forEach((button, i) => button.setAttribute("aria-pressed", String(part !== "*" && values[active].has(units[active].start + i))));
    }
    sync();
    return h("div", { class: "stack" }, input, graphic);
  }

  // 字符串列表（baseURL / models 数组）。
  function listEditor(ctx: PageContext, def: PageListField, { write, read }: { read(): string[]; write(items: string[]): void }) {
    const wrap = h("div", { class: "list" });
    const rows = () => read();
    const render = () => {
      const stored = rows(), items = stored.length ? stored : [""];
      fill(wrap, 
        ...items.map((item, i) => {
          const input = h("input", { type: def.secret ? "password" : "text", value: item, autocomplete: "off", spellcheck: "false", placeholder: def.placeholder ?? "",
            ...(def.secret ? { "aria-label": i === 0 ? (def.ariaLabel ?? def.label) : `${def.ariaLabel ?? def.label} ${i + 1}` } : {}),
            oninput: (e) => { const next = rows(); next[i] = e.target.value; write(next); touch(); } });
          return h("div", { class: "row" }, input,
            def.secret ? h("button", { type: "button", class: "icon", title: "显示/隐藏", onclick() { input.type = input.type === "password" ? "text" : "password"; } }, "👁") : null,
            h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = rows(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"));
        }),
        h("button", { type: "button", class: "ghost", onclick() { const next = rows(); next.push(""); write(next); render(); touch(); } }, def.addLabel));
    };
    render();
    return wrap;
  }

  function urlOrKeyField(ctx: PageContext, def: PageField & PageListField) {
    const read = () => asList(getPath(ctx.layer, def.path)).map(String);
    const write = (items: string[]) => {
      const value = items.length === 0 || (items.length === 1 && items[0] === "") ? undefined : items.length === 1 ? items[0] : items;
      ctx.set(def.path, value);
    };
    return field(ctx, def, listEditor(ctx, def, { read, write }));
  }

  // 名称/值成对列表。read 返回 [[名称, 值], ...]，write 接收同样的结构。
  function kvList(read: () => PagePair[], write: (entries: PagePair[]) => void, addLabel: string) {
    const wrap = h("div", { class: "list" });
    const render = () => {
      fill(wrap,
        ...read().map(([name, value], i) => h("div", { class: "row" },
          h("input", { type: "text", value: name, placeholder: "名称", spellcheck: "false", "aria-label": "名称", onchange(e) { const next = read(); next[i][0] = e.target.value; write(next); touch(); } }),
          h("input", { type: "text", value: value as string, placeholder: "值", spellcheck: "false", "aria-label": "值", oninput(e) { const next = read(); next[i][1] = e.target.value; write(next); touch(); } }),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = read(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"))),
        h("button", { type: "button", class: "ghost", onclick() {
          const next = read(); let name = "x-header", k = 2;
          while (next.some(([n]) => n === name)) name = `x-header-${k++}`;
          next.push([name, ""]); write(next); render(); touch();
        } }, addLabel));
    };
    render();
    return wrap;
  }

  function secretInput(label: string, value: string | undefined, write: (value: string) => void, { caption = label, placeholder }: { caption?: string; placeholder?: string } = {}) {
    const input = h("input", { type: "password", value: value ?? "", placeholder, autocomplete: "off", spellcheck: "false", "aria-label": label,
      oninput: (e) => { write(e.target.value); touch(); } });
    return h("label", { class: "inline grow" }, caption, h("div", { class: "row" }, input,
      h("button", { type: "button", class: "icon", title: `显示/隐藏${label}`, "aria-label": `显示/隐藏${label}`, onclick() { input.type = input.type === "text" ? "password" : "text"; } }, "👁")));
  }

  // ---------- Telegram 登录只在当前页面存活，不写入配置或草稿 ----------
  const pageToken = document.querySelector?.<HTMLMetaElement>('meta[name="page-token"]')?.content;
  const reopenPage = "配置页已失效，请刷新页面";
  const connectionError = "无法连接配置服务，请刷新页面";

  async function configRequest(action: "get" | "set", body: PageObject): Promise<{ options: PageOptions; revision: string; registrationChanged: boolean }> {
    if (!pageToken) throw new Error(reopenPage);
    let response: Response;
    let reply: unknown;
    try {
      response = await fetch(`api/config/${action}`, {
        method: "POST", credentials: "omit", redirect: "error",
        headers: { "Content-Type": "application/json", "X-Page-Token": pageToken }, body: JSON.stringify(body),
      });
      reply = await response.json();
    } catch { throw new Error(connectionError); }
    if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : connectionError);
    if (!isObj(reply) || !isObj(reply.options) || typeof reply.revision !== "string" || !reply.revision) throw new Error(connectionError);
    if (action === "set" && typeof reply.registrationChanged !== "boolean") throw new Error(connectionError);
    return { options: reply.options, revision: reply.revision, registrationChanged: reply.registrationChanged === true };
  }
  type TelegramDraft = Omit<TelegramAccounts, "apiId"> & { apiId?: number };
  const telegramRows: { update(reason: string): void; pause(): void; stop(): void }[] = [];
  let refreshGlobalCredentials: (() => void) | undefined;
  type TelegramMethod = "status" | "start" | "poll" | "password" | "cancel" | "forget";
  type TelegramReply = { state: "starting"; flowId?: string } | { state: "qr"; image: string; expires: number }
    | { state: "empty" | "saved" | "invalid" | "password" | "verifying" | "cancelled" | "expired" } | { state: "failed"; error: string };

  async function telegramRequest(method: TelegramMethod, params: PageObject): Promise<TelegramReply> {
    const unavailable = { state: "failed", error: reopenPage } as const;
    if (!pageToken) return unavailable;
    try {
      const response = await fetch(`api/telegram/${method}`, {
        method: "POST", credentials: "omit", redirect: "error", keepalive: method === "cancel",
        headers: { "Content-Type": "application/json", "X-Page-Token": pageToken }, body: JSON.stringify(params),
      });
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
      placeholder: "personal", autocomplete: "off", spellcheck: "false", oninput(e) { registry.accounts[index] = e.target.value; refreshGlobalCredentials?.(); touch(); } });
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
        value: registry.apiId ?? "", "aria-label": "API ID", oninput(e) { ctx.set([...def.path, "apiId"], numberOf(e.target)); refreshGlobalCredentials?.(); touch(); } })),
      secretInput("API Hash", registry.apiHash, (hash) => { registry.apiHash = hash; refreshGlobalCredentials?.(); })),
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

  // ---------- 账号凭据：随签到预设与余额方式切换填写方式 ----------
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
        const response = await fetch("api/checkin/run", {
          method: "POST", credentials: "omit", redirect: "error",
          headers: { "Content-Type": "application/json", "X-Page-Token": pageToken! },
          body: JSON.stringify({ revision, providerId, keyId }),
        });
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
      button.disabled = !revision || !pageToken || saving || dirty || running || !eligible;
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

  function keyConfigField(ctx: PageContext, def: PageField) {
    const bindingValue = (entry: string | PageObject, key: "cred" | "balance_key") => typeof entry === "string" ? undefined : entry?.[key];
    const read = () => ctx.layer.key ?? ctx.layer.apiKey;
    const inherited = ctx.inherited.key ?? ctx.inherited.apiKey;
    const write = (value: unknown) => { ctx.set(["key"], value); ctx.set(["apiKey"], undefined); };
    const entries = () => asList<string | PageObject>(read());
    const wrap = h("div", { class: "stack" });
    const actionButtons = new Set<HTMLButtonElement>();
    const effective = ctx.kind === "provider" ? mergedFor(state.options, ctx.layer) : undefined;
    const update = (index: number, value: string | PageObject) => {
      const next = entries().slice(); next[index] = value;
      write(Array.isArray(read()) || next.length !== 1 ? next : next[0]);
    };
    const style = balanceChoice(ctx.layer.balance ?? ctx.inherited.balance) ?? "openai";
    const checkin = mergedCheckin(ctx);
    const preset = checkin?.type === "preset" ? L.PRESETS.get(checkin.preset) : undefined;
    const poolOnly = preset?.credential.scope === "account";
    const spec = credSpec(checkin, preset);
    const custom = customOrLegacy(checkin);
    const registry = state.options.global?.telegramAccounts;
    const memberSpec = custom ? { ...spec, hint: "池成员的 cred 单独保留，自定义签到使用池外层的 cred。" } : spec;
    const summary = h("div", { class: "binding-summary" },
      h("p", { class: "hint" }, h("strong", {}, "签到："), credSummary(spec)),
      h("p", { class: "hint" }, h("strong", {}, "余额："), `${BALANCE_SPECS[style].name}，${BALANCE_SPECS[style].summary}`));
    const render = () => {
      const telegramIds: string[] | undefined = (custom || preset?.telegram) && registry && !globalThis.AutocompactTelegramConfig.problem(registry) ? registry.accounts : undefined;
      for (const button of actionButtons) checkinRows.delete(button);
      actionButtons.clear();
      fill(wrap, summary, read() === undefined ? h("p", { class: "hint" }, inherited === undefined ? "尚未配置 API key。" : "正在继承 API key；添加或编辑前可复制继承配置。") : null,
        read() === undefined && ctx.kind === "provider" ? asList<string | PageObject>(inherited).map((entry, index) => h("div", { class: "model account" },
          h("strong", {}, `${isObj(entry) ? entry.name ?? entry.id ?? `账号 ${index + 1}` : `账号 ${index + 1}`}${isObj(entry) && Object.hasOwn(entry, "keys") ? " · 密钥池" : ""}（继承）`),
          h("p", { class: "hint" }, "只读继承账号；复制继承配置后可编辑。"), checkinAction(ctx, effective, index, actionButtons))) : null,
        ...entries().map((entry, index) => {
          const get = () => entries()[index];
          const pool = isObj(entry) && Object.hasOwn(entry, "keys");
          const telegramAccount = isObj(entry) ? entry.telegramAccount : undefined;
          const set = (key: string, value: unknown) => {
            const current = get(); const next: PageObject = isObj(current) ? { ...current } : { key: current };
            if (value === undefined) delete next[key]; else next[key] = value;
            update(index, next);
          };
          const label = `账号 ${index + 1}`;
          const metadata = (key: "id" | "name", text: string) => h("label", { class: "inline" }, text, h("input", { type: "text", value: typeof entry === "string" ? "" : entry?.[key] ?? "", "aria-label": `${label} ${key}`, spellcheck: "false", oninput(e) { set(key, textOf(e.target)); touch(); } }));
          const keys = h("div", { class: "stack" });
          const poolKeys = (): (string | PageObject)[] => (get() as PageObject).keys;
          const renderKeys = () => fill(keys, ...(poolKeys() ?? []).map((binding, keyIndex) => {
            const keyLabel = `${label} 池密钥 ${keyIndex + 1}`;
            const current = () => poolKeys()[keyIndex];
            const put = (key: string, value: string | undefined) => {
              const item = current(); const next: PageObject = isObj(item) ? { ...item } : { key: item };
              if (value === undefined) delete next[key]; else next[key] = value;
              set("keys", poolKeys().map((item, i) => i === keyIndex ? next : item));
            };
            return h("div", { class: "key-pool" }, secretInput(keyLabel, isObj(binding) ? binding.key : binding, (value) => {
              if (isObj(current())) put("key", value);
              else set("keys", poolKeys().map((item, i) => i === keyIndex ? value : item));
            }), !poolOnly && credentialBinding(() => bindingValue(current(), "cred"), (value) => put("cred", value), `${keyLabel} cred`, memberSpec),
            balanceBinding(() => bindingValue(current(), "balance_key"), (value) => put("balance_key", value), `${keyLabel} balance_key`, style),
            h("button", { type: "button", class: "link", onclick() { set("keys", poolKeys().filter((_, i) => i !== keyIndex)); renderKeys(); touch(); } }, `移除 ${keyLabel}`));
          }), h("button", { type: "button", class: "ghost", onclick() { set("keys", [...poolKeys(), ""]); renderKeys(); touch(); } }, `添加 ${label} 池密钥`));
          if (pool) renderKeys();
          return h("div", { class: "model account" }, h("div", { class: "row" }, h("strong", { class: "grow" }, pool ? `${label} · 密钥池` : label),
            h("button", { type: "button", class: "icon", "aria-label": `移除 ${label}`, onclick() { const next = entries().filter((_, i) => i !== index); write(next.length ? next : undefined); render(); touch(); } }, "✕")),
            h("div", { class: "model-grid" }, metadata("id", "账号 ID（可选）"), metadata("name", "显示名称（可选）")),
            pool ? keys : secretInput(`${label} API key`, isObj(entry) ? entry.key : entry, (value) => { if (isObj(get())) set("key", value); else update(index, value); }),
            preset?.telegram ? h("label", { class: "inline" }, "Telegram 账号", h("select", { "aria-label": `${label} Telegram 账号`,
              onchange(e) { set("telegramAccount", e.target.value || undefined); touch(); } },
              h("option", { value: "", selected: !telegramAccount }, telegramIds?.length ? "请选择账号" : "请先配置全局 Telegram Accounts"),
              telegramAccount && !telegramIds?.includes(telegramAccount) ? h("option", { value: telegramAccount, selected: true }, `${telegramAccount}（未配置）`) : null,
              telegramIds?.map(id => h("option", { value: id, selected: id === telegramAccount }, id)))) : null,
            credentialBinding(() => bindingValue(get(), "cred"), (value) => set("cred", value), `${label} cred`, spec, custom ? telegramIds : undefined),
            pool ? null : balanceBinding(() => bindingValue(get(), "balance_key"), (value) => set("balance_key", value), `${label} balance_key`, style), checkinAction(ctx, effective, index, actionButtons));
        }), h("div", { class: "model-toolbar" },
          inherited !== undefined && read() === undefined ? h("button", { type: "button", class: "secondary small", onclick() { write(clone(inherited)); render(); touch(); } }, "复制继承的账号配置") : null,
          h("button", { type: "button", class: "ghost", onclick() { write([...entries(), ""]); render(); touch(); } }, "添加 API key 账号"),
          h("button", { type: "button", class: "ghost", onclick() { write([...entries(), { keys: [""] }]); render(); touch(); } }, "添加账号池")));
    };
    if (ctx.kind === "global" && (custom || preset?.telegram)) refreshGlobalCredentials = render;
    render();
    return field({ ...ctx, set: (_, value) => write(value) }, { ...def, own: read() !== undefined }, wrap);
  }

  function headersField(ctx: PageContext, def: PageField) {
    const read = () => (isObj(getPath(ctx.layer, def.path)) ? Object.entries(getPath(ctx.layer, def.path)) : []);
    const write = (entries: PagePair[]) => ctx.set(def.path, entries.length ? Object.fromEntries(entries) : undefined);
    return field(ctx, def, kvList(read, write, "添加请求头"));
  }

  function promptField(ctx: PageContext, def: PageField) {
    const value = getPath(ctx.layer, def.path);
    const mode = value === undefined ? "" : value === false ? "off" : value === true ? "builtin" : "custom";
    const inheritedValue = getPath(ctx.inherited, def.path);
    const inherited = inheritedValue === undefined ? false : inheritedValue;
    const effective = value === undefined ? inherited : value;
    const inheritedMode = effective === false ? "关闭" : effective === true ? "内置提示词" : "自定义提示词";
    const area = h("textarea", { rows: 4, spellcheck: "false", value: typeof effective === "string" ? effective : "", placeholder: "自定义提示词；{n} 会替换为 maxMessages",
      oninput: (e) => { ctx.set(def.path, e.target.value === "" ? "" : e.target.value); touch(); } });
    area.hidden = effective !== "custom" && typeof effective !== "string";
    const select = h("select", { onchange(e) {
      const v = e.target.value;
      ctx.set(def.path, v === "" ? undefined : v === "off" ? false : v === "builtin" ? true : (area.value || "当前自动压缩窗口为 {n} 条消息，工具调用和结果也计数。超过窗口后历史会自动压缩，请减少工具调用轮次，尽量批量调用工具。"));
      if (v === "custom" && !area.value) area.value = getPath(ctx.layer, def.path);
      area.hidden = v !== "custom"; touch();
    } },
      h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${inheritedMode}）` : "默认（关闭）"),
      h("option", { value: "off", selected: mode === "off" }, "关闭"),
      h("option", { value: "builtin", selected: mode === "builtin" }, "使用内置提示词"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"));
    return field(ctx, def, h("div", { class: "stack" }, select, area));
  }

  function checkinField(ctx: PageContext, def: PageField) {
    const set = ctx.set;
    ctx = { ...ctx, set(path, value) {
      if (path.length === 1 && path[0] === "checkin" && value === undefined) {
        const bucket = { ...stash.get(ctx.layer) };
        delete bucket.checkin; delete bucket.checkinCustomType;
        stash.set(ctx.layer, bucket);
      }
      set(path, value);
    } };
    const own = ctx.layer.checkin, inherited = ctx.inherited.checkin;
    const effective = L.mergeConfig({ checkin: clone(inherited) }, own === undefined ? {} : { checkin: own }).checkin;
    const mode = own === undefined ? "" : own === false ? "disabled" : customOrLegacy(effective) ? "custom" : isObj(effective) ? effective.type : "invalid";
    const label = (value: PageObject | false | undefined) => value === undefined || value === false ? "关闭" : value?.type === "preset" ? "预设" : customOrLegacy(value) ? "自定义" : "无效配置";
    const switchMode = (next: string) => {
      const bucket = { ...stash.get(ctx.layer) };
      if (next === "custom" && bucket.checkinCustomType === "module") bucket.checkinCustomType = "code";
      const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
      if (isObj(current)) bucket.checkin = clone(current);
      if (customOrLegacy(current)) bucket.checkinCustomType = current.type;
      stash.set(ctx.layer, bucket);
      const previous = isObj(current) ? current : bucket.checkin ?? inherited;
      ctx.set(["checkin"], L.checkinForMode(previous, next === "custom" ? (bucket.checkinCustomType === "module" ? "code" : bucket.checkinCustomType ?? "custom") : next));
      renderMain(); touch();
    };
    const picker = h("select", { "aria-label": "签到方式", onchange: (e) => switchMode(e.target.value) },
      h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${label(inherited)}）` : `默认（${label(inherited)}）`),
      h("option", { value: "disabled", selected: mode === "disabled" }, "关闭"),
      h("option", { value: "preset", selected: mode === "preset", disabled: !L.PRESETS.size }, L.PRESETS.size ? "预设" : "预设（暂无可用预设）"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"),
      !["", "disabled", "preset", "custom"].includes(mode) ? h("option", { value: mode ?? "invalid", selected: true }, "无效配置，请选择方式") : null);
    const active = isObj(effective), preset = effective?.type === "preset", custom = customOrLegacy(effective), code = effective?.type === "code";
    const selectedPreset = preset ? L.PRESETS.get(effective.preset) : undefined;
    const legacy = effective?.type === "module";
    const sourceDef = { path: ["checkin", "source"], label: code ? "异步函数体（source）" : "模块代码（source）", wide: true,
      hint: code ? "只填写 async function(ctx) 的函数体，可用 await / return；不要填写 export、完整函数或函数表达式。上传文件会切换为模块代码。"
        : "填写或上传 UTF-8 JS / MJS 模块，需 export default async function(ctx)。内容随配置保存，不依赖本地路径；不支持相对路径导入。" };
    let uploadRequest = 0;
    const source = custom && !legacy ? javascriptEditor(effective.source ?? "", sourceDef.label,
      code ? "const response = await ctx.fetch(\"checkin\", { method: \"POST\", headers: ctx.headers });\nreturn { outcome: response.ok ? \"done\" : \"failed\" };" : "export default async function(ctx) {\n  return { outcome: \"done\" };\n}",
      (value) => { uploadRequest++; ctx.set(["checkin", "source"], value); touch(); }) : null;
    const version = renderVersion;
    const fileInput = custom ? h("input", { type: "file", accept: ".js,.mjs,text/javascript,application/javascript", "aria-label": "上传签到文件",
      async onchange(e) {
        const file = e.target.files?.[0];
        const request = ++uploadRequest;
        if (!file) return;
        try {
          if (!/\.(?:m?js)$/i.test(file.name)) throw new Error("请选择 .js 或 .mjs 文件");
          const text = (await file.text()).replace(/^﻿/, "");
          if (version !== renderVersion || request !== uploadRequest) return;
          if (!text.trim()) throw new Error("文件内容为空，请选择包含签到模块代码的文件");
          const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
          ctx.set(["checkin"], { ...L.checkinForMode(current, "upload"), source: text });
          renderMain(); touch(); showStatus("已载入文件，请检查代码后保存配置。");
        } catch (error) {
          if (version === renderVersion && request === uploadRequest) {
            const { message } = error as Error;
            showStatus(message === "请选择 .js 或 .mjs 文件" || message?.startsWith("文件内容为空") ? message : "读取文件失败，请重新选择文件。", "error");
          }
        } finally { e.target.value = ""; }
      } }) : null;
    return h("div", { class: "field wide stack" },
      field(ctx, def, picker),
      preset ? field(ctx, { path: ["checkin", "preset"], label: "签到预设", wide: true, hint: selectedPreset?.ui.hint },
        h("select", { "aria-label": "签到预设", onchange(e) { ctx.set(["checkin", "preset"], e.target.value); renderMain(); touch(); } },
          Array.from(L.PRESETS.values(), (entry) => h("option", { value: entry.id, selected: entry === selectedPreset }, presetTitle(entry))),
          !selectedPreset ? h("option", { value: effective.preset ?? "", selected: true }, "请选择有效预设") : null)) : null,
      custom ? field(ctx, { path: ["checkin", "type"], label: "自定义方式", wide: true, hint: "函数体与模块共用 source，切换后请按对应格式检查代码。" },
        h("select", { "aria-label": "自定义方式", onchange: (e) => switchMode(e.target.value) },
          h("option", { value: "code", selected: code }, "异步函数体"),
          h("option", { value: "upload", selected: effective.type === "upload" }, "模块代码（支持上传）"),
          legacy ? h("option", { value: "legacy", selected: true, disabled: true }, "旧配置（请上传文件替换）") : null)) : null,
      custom ? h("div", { class: "stack" },
        h("label", { class: "inline" }, "上传签到文件", fileInput),
        h("p", { class: "hint" }, "选择 .js / .mjs 文件会替换 source 并切换为模块代码；仅在浏览器读取，保存配置后由独立服务执行。"),
        legacy ? h("p", { class: "hint warn" }, "当前配置仍引用旧本地模块，未修改时继续兼容。页面不再编辑文件路径，请上传文件替换，或切换到代码方式。") : null) : null,
      custom ? h("p", { class: "hint warn" }, "仅运行你信任的代码：签到在独立服务进程执行，不是沙箱，可访问凭据及服务用户的本机资源。能打开配置页的用户可读取密钥并配置签到代码。配置页只做语法高亮，不导入或执行代码。") : null,
      custom ? h("p", { class: "hint" }, "在全局 Telegram Accounts 扫码登录后，将账号或密钥池外层的 cred 设为对应账号 ID。脚本可通过 ctx.telegram 操作该个人账号，连接和等待回复都计入签到总超时。") : null,
      active ? h("p", { class: "hint" }, "独立服务按 Cron 自动签到，退出 Magpie 后仍继续运行。账号或池外层填写非空 cred 即参与签到，也可保存后在账号卡片立即签到。预设需要填写对应账号的网页 refresh token、Cookie 或登录凭据。") : null,
      active && !preset ? field(ctx, { path: ["checkin", "refreshToken"], label: "刷新令牌（refreshToken）", wide: true,
        hint: "可选；脚本通过 ctx.refreshToken 读取（未配置时为空字符串），自定义签到不会自动刷新令牌。清空输入会显式覆盖继承，重置恢复继承。" },
        h("input", { type: "password", "aria-label": "刷新令牌（refreshToken）", autocomplete: "off", spellcheck: "false", value: effective.refreshToken ?? "",
          placeholder: "可选网页刷新令牌", oninput(e) { ctx.set(["checkin", "refreshToken"], e.target.value); touch(); } })) : null,
      custom && !legacy ? field(ctx, sourceDef, source) : null,
      active ? simple(ctx, { type: "int", path: ["checkin", "timeoutMs"], label: "签到超时（ms）", min: 100, def: 15000, hint: "至少 100 的整数，默认 15000；0 不允许。留空继承或使用默认值。" }) : null,
      custom ? h("details", {}, h("summary", {}, "ctx 与返回结果约定"),
        h("div", { class: "stack" },
          h("p", { class: "hint" }, "ctx 包含 id、baseURL、baseURLs、protocol、key、keys、credential、refreshToken、headers（Headers）、provider（宿主描述）、signal 和 fetch。ctx.credential 是当前 API key 对象的 cred，ctx.refreshToken 来自可选 checkin.refreshToken；未配置时为空字符串，不会自动用作请求认证，自定义签到不会自动刷新。"),
          h("p", { class: "hint" }, "ctx.fetch 将相对路径解析到首个 API 根地址，沿用超时、http1Only 和 TLS 设置，redirect 为 error。它不会自动添加认证；如需认证，请显式传入 headers: ctx.headers。"),
          h("p", { class: "hint" }, "只有 cred 去除首尾空白后精确匹配全局 ID 才有 ctx.telegram，ctx.credential 仍为原文。sendMessage(peer, text) 发送纯文本；getMessages(peer, limit) 从新到旧读取 1–100 条消息，默认 10 条。"),
          h("p", { class: "hint" }, "waitForReply(peer, afterId) 等待该对话中 ID 更大的第一条非本人消息；clickButton(peer, messageId, text) 仅点击文字完全匹配且唯一的回调按钮，返回应答文字。"),
          h("p", { class: "hint" }, "返回 { outcome: \"done\" } 等结果。Magpie outcome：claimed、done、ineligible、inactive、captcha、failed。错误默认返回安全提示，不回显凭据。"))) : null);
  }

  function templatesField(ctx: PageContext, def: PageField) {
    const wrap = h("div", { class: "list" });
    const names = () => Object.keys(isObj(state.options.templates) ? state.options.templates : {});
    const read = () => asList(ctx.layer.templates).map(String);
    const write = (items: string[]) => ctx.set(["templates"], items.length ? items : undefined);
    const render = () => {
      const chosen = read(), free = names().filter((n) => !chosen.includes(n));
      fill(wrap, 
        ...chosen.map((name, i) => h("div", { class: "row chip" }, h("span", { class: "grow" }, `${i + 1}. ${name}`),
          h("button", { type: "button", class: "icon", title: "上移", disabled: i === 0, onclick() { const n = read(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); renderMain(); touch(); } }, "↑"),
          h("button", { type: "button", class: "icon", title: "下移", disabled: i === chosen.length - 1, onclick() { const n = read(); [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); renderMain(); touch(); } }, "↓"),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const n = read(); n.splice(i, 1); write(n); renderMain(); touch(); } }, "✕"))),
        free.length ? h("select", { onchange(e) { if (!e.target.value) return; write([...read(), e.target.value]); renderMain(); touch(); } },
          h("option", { value: "" }, chosen.length ? "追加模板…" : "选择模板…"), free.map((n) => h("option", { value: n }, n))) : null,
        !chosen.length && !free.length ? h("p", { class: "hint" }, "暂无模板，可在侧边栏新建。") : null);
    };
    render();
    return field(ctx, def, wrap);
  }

  const { modelsField } = globalThis.AutocompactModelEditor({ L, state, stash, clone, h, fill, touch, uniqueName, listEditor, field, valueEditor, kvList, mergedFor, isObj, asList, getPath, setPath, textOf, numberOf, renameKey, showStatus });

  // ---------- 表单布局 ----------
  const B = (path: string[], label: string, hint: string, extra: { def?: boolean; disabled?: boolean; rerender?: boolean } = {}): SimpleField => ({ type: "bool", path, label, hint, ...extra });
  function sections(ctx: PageContext, protocol?: PageProtocol): Section[] {
    const provider = ctx.kind === "provider";
    const responsesOnly = () => protocol !== undefined && protocol !== "responses";
    // 顺序按依赖排列：余额与签到先于账号，账号卡片里的 cred / balance_key 随二者自动切换。
    return [
      { title: "基本", desc: provider ? "名称、协议与模板引用。" : "协议。", fields: [
        ...(provider ? [
          { type: "bool" as const, path: ["enabled"], label: "启用", def: true, hint: "关闭后不再注册，数据保留。" },
          { type: "text" as const, path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
        ] : []),
        { type: "select", path: ["protocol"], label: "上游协议", options: ["responses", "chat", "anthropic"], def: "responses", rerender: true, hint: "决定请求路径：/responses、/chat/completions 或 /messages。" },
        ...(provider ? [{ type: "templates" as const, path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖全局设置，供应商自身优先。" }] : []),
      ] },
      { title: "连接", desc: provider ? "上游地址、请求头与传输选项。" : "请求头、超时与传输选项。", fields: [
        ...(provider ? [{ type: "urls" as const, path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址（如 /v1），多个地址按顺序故障转移。" }] : []),
        { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "不要放 Authorization，认证使用密钥。" },
        B(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
        B(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭会跳过证书校验，仅用于自签名的开发环境。", { def: true }),
        { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
      ] },
      { title: "重试", desc: "上游瞬时失败时按指数退避重试；网络异常、408、429 和 5xx 触发，2xx 后不重试。", collapsed: true, fields: [
        { type: "int", path: ["retry", "maxRetries"], label: "单账号重试次数", min: 0, max: 20, def: 0, hint: "单个账号（非账号池）额外重试次数；0 关闭。" },
        { type: "int", path: ["retry", "pool", "sameKeyRetries"], label: "池内原地重试次数", min: 0, max: 20, def: 0, hint: "账号池每个 key 先按此次数原地退避重试，再换 key。" },
        { type: "int", path: ["retry", "pool", "switchKeyRetries"], label: "池内换 key 次数", min: 0, max: 20, hint: "换到不同 key 的次数上限；留空沿用现有尝试全部 key。" },
        { type: "int", path: ["retry", "initialDelayMs"], label: "首次退避（ms）", min: 0, max: 600000, def: 500, hint: "第 n 次重试等待 min(最大退避, 首次退避 × 2^(n-1))。" },
        { type: "int", path: ["retry", "maxDelayMs"], label: "最大退避（ms）", min: 0, max: 600000, def: 30000, hint: "单次等待上限；Retry-After 也受此限制。" },
      ] },
      { title: "余额查询", desc: "选择余额接口样式，账号卡片里的 balance_key 随之切换。", fields: [
        { type: "balance", path: ["balance"], label: "余额显示", def: "openai", hint: "选择余额查询接口样式；默认使用 OpenAI style。仅用于显示，不影响路由或推理。" },
      ] },
      { title: "供应商签到", desc: "选择签到方式，账号卡片里的 cred 随所选预设切换。", fields: [
        { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "签到策略可全局或按模板继承；签到凭据需通过每个 API key 对象的 cred 单独绑定，有凭据的账号参与签到。" },
        { type: "cron", path: ["checkinCron"], label: "签到 Cron", def: L.checkinCron.defaultExpression, wide: true, hint: "独立服务后台调度；配置签到方式及账号或池外层 cred 即启用。点击各项选择时间，或填写五段表达式。按服务本地时间执行，错过不补，失败不重试。" },
      ] },
      ...(provider ? [
        { title: "账号与密钥", desc: "同一供应商下的每个 API key / 池注册为独立 Magpie auth 账号。", fields: [
          { type: "keyConfig" as const, path: ["key"], label: "API key / 账号池", wide: true, hint: "可填写账号 ID、显示名称、cred（签到凭据）和 balance_key（余额令牌）；账号池可添加多把密钥并分别绑定凭据。cred 与 balance_key 的填写方式随上方签到预设和余额方式自动切换。" },
        ] },
        { title: "模型", desc: "自动获取、ID 列表或手动声明。", fields: [{ type: "models" as const, path: ["models"], label: "模型列表", wide: true, noReset: false }] },
      ] : []),
      { title: "压缩策略", desc: "触发条件、保留比例与提示词。", fields: [
        { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "消息数超过该值才压缩；0 或留空表示不压缩。" },
        { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5, hint: "压缩后保留 maxMessages 的此比例（0–1）。" },
        { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩整个历史；留空则禁用。" },
        B(["enablePack"], "启用 pack", "最后一级压缩；关闭后全部失败会返回 422。", { def: true }),
        B(["compactionNotice"], "压缩后输出提示", "压缩成功后先输出一条提示。", { def: false }),
        { type: "int", path: ["maxRequests"], label: "session ID 轮换（请求数）", min: 0, max: 100000, def: 0, hint: "每成功推理这么多次后更换 session ID。" },
        { type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, hint: "提示模型节约上下文，仅在 maxMessages > 0 时注入。" },
      ] },
      { title: "摘要", desc: "摘要阶段的服务、模型与限额。", collapsed: true, fields: [
        B(["summary", "enabled"], "启用摘要", "关闭后跳过摘要阶段。", { def: true }),
        { type: "providerRef", path: ["summary", "provider"], label: "摘要服务", hint: "默认使用当前供应商，也可选其他已启用的供应商。" },
        { type: "text", path: ["summary", "model"], label: "摘要模型", hint: "别名或实际 ID；所选供应商未配置 models 时必填。" },
        { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
        { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
        { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
        { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "替换默认摘要提示词；留空使用默认值。" },
      ] },
      { title: "Responses 原生压缩", desc: "仅 responses 协议使用。", collapsed: true, note: protocol !== undefined && protocol !== "responses" ? "仅 responses 协议生效。" : "", fields: [
        B(["responses", "enabled"], "启用原生压缩", "关闭后跳过原生压缩，直接进入摘要。", { def: true }),
        { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
        { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
      ] },
      { title: "搜索与传输", desc: "联网搜索能力；传输使用 HTTP/SSE，WebSocket 已停用。", collapsed: true, fields: [
        B(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
        B(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: responsesOnly() }),
      ] },
      { title: "诊断与存储", desc: "诊断日志与对话状态目录。", collapsed: true, fields: [
        B(["diagnostics"], "诊断日志", "将请求结构和压缩结果写入独立服务日志，不记录正文或凭据。显式启动时查看服务终端输出；自动启动不写入 Magpie 日志，排查时请手动运行 npm run service。", { def: false }),
        { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；同一供应商的后续账号自动使用子目录。留空使用默认位置。" },
      ] },
    ];
  }

  function renderField(ctx: PageContext, def: FormField) {
    switch (def.type) {
      case "urls": return urlOrKeyField(ctx, def);
      case "keyConfig": return keyConfigField(ctx, def);
      case "headers": return headersField(ctx, def);
      case "prompt": return promptField(ctx, def);
      case "templates": return templatesField(ctx, def);
      case "models": return modelsField(ctx, def);
      case "checkin": return checkinField(ctx, def);
      case "telegramAccounts": return telegramAccountsField(ctx, def);
      default: return simple(ctx, def);
    }
  }

  function renderForm(selection: PageFormSelection) {
    const { kind, name } = selection;
    const layer = layerOf(selection)!;
    const provider = kind === "provider";
    const ctx: PageContext = { kind, layer, name, set: (path, value) => setPath(layer, path, value), inherited: provider ? mergedFor(state.options, { templates: layer.templates }) : kind === "template" ? mergedFor(state.options, {}) : {} };
    const protocol = provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? ctx.inherited.protocol);
    const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : (layer.name || name);
    const intro = kind === "global" ? "所有供应商共用的默认值，供应商或模板中的同名选项优先。"
      : kind === "template" ? "可复用的配置片段，由供应商引用。"
      : `供应商 ID：${name}`;
    const identityRow = kind === "global" ? null : h("div", { class: "field wide" },
      h("div", { class: "field-head" }, h("label", {}, kind === "provider" ? "供应商 ID" : "模板名称")),
      h("input", { type: "text", value: name, spellcheck: "false", onchange: (e) => renameEntry(kind as PageEntryKind, name!, e.target.value, e.target) }),
      h("p", { class: "hint" }, kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用它的供应商。"),
      h("span", { class: "error-text", role: "alert" }));
    const actions = kind === "provider" ? [h("button", { type: "button", class: "secondary", onclick: () => duplicateProvider(name) }, "复制"), armed("删除", () => removeEntry(kind, name))]
      : kind === "template" ? [armed("删除", () => removeEntry(kind, name))] : [];
    errorSlots = new Map();
    const defs = sections(ctx, protocol);
    const scopeErrors = errorsFor(scopeOf(state.sel));
    const ids = defs.map((_, i) => `sec-${i}`);
    // 折叠卡片：用户手动展开/收起优先；否则有已填写的值或校验问题时自动展开。
    const sectionOpen = (s: Section) => scopeErrors.some((e) => s.fields.some((f) => e.field.startsWith(f.path.join("."))))
      || (state.open.has(s.title) ? state.open.get(s.title) : s.fields.some((f) => getPath(layer, f.path) !== undefined));
    const jump = (index: number) => {
      const el = document.getElementById(ids[index]);
      if (!el) return;
      if (el.tagName === "DETAILS") (el as HTMLDetailsElement).open = true;
      el.scrollIntoView();
    };
    const body = (s: Section) => [s.note ? h("p", { class: "hint warn" }, s.note) : null, h("div", { class: "grid" }, s.fields.map((f) => renderField(ctx, f)))];
    const card = (s: Section, index: number) => collapsibleCard(`${selection.kind}:${s.title}`, s.title, s.desc, body(s), { id: ids[index], open: sectionOpen(s) && !s.collapsed, summary: h("summary", {}, h("h3", {}, s.title), s.desc ? h("p", { class: "card-desc" }, s.desc) : null) });
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, title), h("p", { class: "intro" }, intro)), h("div", { class: "actions" }, actions)),
      notices,
      h("nav", { class: "jump", "aria-label": "页内导航" }, defs.map((s, index) => h("button", { type: "button", class: "chip-link", onclick: () => jump(index) }, s.title))),
      ...defs.map(card),
      identityRow ? collapsibleCard(`${selection.kind}:identity`, kind === "provider" ? "标识" : "名称", undefined, h("div", { class: "grid" }, identityRow), { open: true }) : null);
  }

  // ---------- JSON 源码 ----------
  const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const escapeHtml = (text: string) => text.replace(/[&<>]/g, (c) => ESC[c]);
  // 轻量 JSON 高亮：键、字符串、数字、布尔/null、标点，按词法切分而不解析。
  function highlight(text: string) {
    const re = /("(?:\\.|[^"\\\n])*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;
    let out = "", last = 0, m;
    while ((m = re.exec(text))) {
      out += escapeHtml(text.slice(last, m.index));
      const cls = m[1] !== undefined ? (m[2] ? "tk-key" : "tk-str") : m[3] !== undefined ? "tk-num" : m[4] !== undefined ? "tk-lit" : "tk-punc";
      out += `<span class="${cls}">${escapeHtml(m[1] !== undefined ? m[1] : m[0])}</span>` + (m[2] ? `<span class="tk-punc">${escapeHtml(m[2])}</span>` : "");
      last = re.lastIndex;
    }
    return out + escapeHtml(text.slice(last)) + "\n ";
  }

  // 仅做词法着色，容忍未完成的输入；所有源码先转义，不解析 HTML 或执行 JS。
  function highlightJavascript(text: string) {
    const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|`(?:\\[\s\S]|[^`\\])*`?|\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|try|typeof|var|void|while|yield)\b|\b(?:true|false|null|undefined)\b|\b(?:0[xob][\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?n?)\b|[{}[\]();,.:]/gi;
    let out = "", last = 0;
    for (const match of text.matchAll(re)) {
      const token = match[0];
      const cls = token.startsWith("//") || token.startsWith("/*") ? "tk-comment" : /^["'`]/.test(token) ? "tk-str"
        : /^\d/.test(token) ? "tk-num" : /^(true|false|null|undefined)$/.test(token) ? "tk-lit"
          : /^[\w]+$/.test(token) ? "tk-key" : "tk-punc";
      out += escapeHtml(text.slice(last, match.index)) + `<span class="${cls}">${escapeHtml(token)}</span>`;
      last = match.index + token.length;
    }
    return out + escapeHtml(text.slice(last)) + "\n ";
  }

  function javascriptEditor(value: string, label: string, placeholder: string, onChange: (value: string) => void) {
    const pre = h("pre", { class: "mono", "aria-hidden": "true" });
    const area = h("textarea", { class: "mono", spellcheck: "false", wrap: "off", "aria-label": label,
      autocapitalize: "off", autocomplete: "off", value, placeholder,
      oninput() { paint(); onChange(area.value); },
      onscroll() { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; } });
    const paint = () => { pre.innerHTML = highlightJavascript(area.value); pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; };
    paint();
    return h("div", { class: "json-editor code-editor" }, pre, area);
  }

  function renderJson() {
    errorSlots = new Map();
    const pre = h("pre", { class: "json-hl mono", "aria-hidden": "true" });
    const area = h("textarea", { id: "json", class: "mono json-input", spellcheck: "false", wrap: "off", "aria-label": "JSON 源码", value: state.jsonText, oninput(e) {
      state.jsonText = e.target.value;
      paint();
      try {
        const parsed = JSON.parse(state.jsonText);
        if (!isObj(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = parsed; showStatus("");
      } catch (error) { showStatus(`JSON 格式错误：${(error as Error).message}`, "error"); }
      touch();
    }, onscroll() { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; } });
    const paint = () => { pre.innerHTML = highlight(area.value); pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; };
    paint();
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "JSON 源码"), h("p", { class: "intro" }, "直接编辑完整配置，仅支持严格 JSON（不含注释）。")),
        h("div", { class: "actions" }, h("button", { type: "button", class: "secondary", onclick() { if (applyJson()) { state.jsonText = JSON.stringify(state.options, null, 2); area.value = state.jsonText; paint(); showStatus("已载入表单。"); touch(); } } }, "应用"))),
      notices,
      collapsibleCard("json:source", "JSON 源码", undefined, h("div", { class: "json-editor" }, pre, area), { open: true }));
  }
  function applyJson() {
    try {
      const parsed = JSON.parse(state.jsonText);
      if (!isObj(parsed)) throw new Error("最外层必须是 JSON 对象");
      state.options = parsed;
      showStatus("");
      return true;
    } catch (error) {
      showStatus(`JSON 格式错误：${(error as Error).message}`, "error");
      return false;
    }
  }

  // ---------- 路由管理 ----------
  function takeoverObject(create = false) {
    if (!create) return isObj(state.options.global) && isObj(state.options.global.takeoverRouting) ? state.options.global.takeoverRouting : undefined;
    state.options.global ??= {};
    if (!isObj(state.options.global.takeoverRouting)) state.options.global.takeoverRouting = {};
    return state.options.global.takeoverRouting;
  }

  function renderRoutes() {
    const takeover = takeoverObject() ?? {};
    const takeoverError = h("span", { class: "error-text", role: "alert" });
    errorSlots = new Map([["takeoverRouting", takeoverError]]);
    const providers = isObj(state.options.providers) ? state.options.providers : {};
    const enabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false).map(([id]) => id);
    const disabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled === false).map(([id]) => id);
    const order = L.effectiveRouteOrder(takeover.order, enabledIds);
    const derived = L.takeoverDerived(state.options);
    for (const [alias, info] of Object.entries(discoveredCatalog)) {
      const entry = derived[alias] ?? (derived[alias] = { providers: [], protocols: [] });
      for (const id of info.providers) if (enabledIds.includes(id) && !entry.providers.includes(id)) entry.providers.push(id);
      for (const protocol of info.protocols) if (!entry.protocols.includes(protocol)) entry.protocols.push(protocol);
    }
    const announcement = h("p", { class: "hint", role: "status", "aria-live": "polite" });

    const saveOrder = (next: string[], message: string) => {
      takeoverObject(true).order = next;
      announcement.textContent = message;
      renderMain();
      touch();
    };
    const moveRoute = (from: number, to: number) => {
      if (to < 0 || to >= order.length || from === to) return;
      const next = [...order];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      saveOrder(next, `${moved} 已移至优先级 ${to + 1}`);
    };

    let drag: { id: string; from: number; pointerId: number; row: HTMLElement } | undefined;
    const clearDrag = () => {
      if (!drag) return;
      drag.row.classList.remove("dragging");
      for (const row of main.querySelectorAll(".route-row.drag-over")) row.classList.remove("drag-over");
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragCancel);
      drag = undefined;
    };
    const onDragMove = (event: PointerEvent) => {
      if (!drag) return;
      for (const row of main.querySelectorAll(".route-row.drag-over")) row.classList.remove("drag-over");
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      if (target instanceof HTMLElement && target.dataset.route && target.dataset.route !== drag.id) target.classList.add("drag-over");
    };
    const onDragEnd = (event: PointerEvent) => {
      if (!drag) return;
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      const from = drag.from, targetId = target instanceof HTMLElement ? target.dataset.route : undefined;
      clearDrag();
      if (targetId) moveRoute(from, order.indexOf(targetId));
    };
    const onDragCancel = () => clearDrag();

    const rows = order.map((id, index) => {
      const cfg = providers[id] ?? {};
      const models = Object.entries(derived).filter(([, entry]) => entry.providers.includes(id)).map(([alias]) => alias);
      const shared = models.filter((alias) => (derived[alias]?.providers.length ?? 0) > 1);
      const handle = h("button", { type: "button", class: "icon route-handle", title: `拖动调整 ${id} 的优先级`, "aria-label": `拖动调整 ${id} 的优先级`, onpointerdown(event) {
        const pointer = event as unknown as PointerEvent;
        pointer.preventDefault();
        (event.currentTarget as HTMLElement).setPointerCapture(pointer.pointerId);
        const row = (event.currentTarget as HTMLElement).closest(".route-row") as HTMLElement;
        drag = { id, from: index, pointerId: pointer.pointerId, row };
        row.classList.add("dragging");
        window.addEventListener("pointermove", onDragMove);
        window.addEventListener("pointerup", onDragEnd);
        window.addEventListener("pointercancel", onDragCancel);
      }, onkeydown(event) {
        const key = event as unknown as KeyboardEvent;
        if (key.key === "ArrowUp") { key.preventDefault(); moveRoute(index, index - 1); }
        if (key.key === "ArrowDown") { key.preventDefault(); moveRoute(index, index + 1); }
      } }, "⠿");
      const row = h("div", { class: "route-row", "data-route": id },
        h("span", { class: "route-rank" }, String(index + 1)),
        handle,
        h("div", { class: "route-info" },
          h("strong", {}, `${isObj(cfg) && typeof cfg.name === "string" && cfg.name ? cfg.name : id}`, h("span", { class: "hint" }, ` · ${id}`)),
          h("p", { class: "hint" }, `协议 ${typeof cfg.protocol === "string" ? cfg.protocol : "responses"} · 公开模型 ${models.length ? models.join("、") : "暂无"}${shared.length ? ` · 重叠：${shared.join("、")}` : ""}`)),
        h("div", { class: "route-actions" },
          h("button", { type: "button", class: "icon", title: "提高优先级", "aria-label": `提高 ${id} 的优先级`, disabled: index === 0, onclick: () => moveRoute(index, index - 1) }, "↑"),
          h("button", { type: "button", class: "icon", title: "降低优先级", "aria-label": `降低 ${id} 的优先级`, disabled: index === order.length - 1, onclick: () => moveRoute(index, index + 1) }, "↓")));
      return row;
    });

    const providerMeta = isObj(takeover.provider) ? takeover.provider : {};
    const setProviderMeta = (value: string | undefined) => {
      const target = takeoverObject(true);
      const provider = isObj(target.provider) ? target.provider : (target.provider = {});
      if (value === undefined) delete provider.name; else provider.name = value;
      if (!Object.keys(provider).length) delete target.provider;
      touch();
    };
    const metadata = isObj(takeover.metadata) ? takeover.metadata : {};
    const aliases = [...new Set([...Object.keys(derived), ...Object.keys(metadata)])].sort();
    const writeMeta = (alias: string, key: string, value: unknown) => {
      const target = takeoverObject(true);
      const bucket = isObj(target.metadata) ? target.metadata : (target.metadata = {});
      const entry = isObj(bucket[alias]) ? bucket[alias] : (bucket[alias] = {});
      if (value === undefined) delete entry[key]; else entry[key] = value;
      touch();
    };
    const readMeta = (alias: string, key: string) => isObj(metadata[alias]) ? metadata[alias][key] : undefined;
    const resetMeta = (alias: string) => {
      const target = takeoverObject(true);
      if (isObj(target.metadata)) {
        delete target.metadata[alias];
        if (!Object.keys(target.metadata).length) delete target.metadata;
      }
      renderMain(); touch();
    };
    const boolControl = (alias: string, key: string, label: string) => {
      const value = readMeta(alias, key);
      const select = h("select", { "aria-label": `${alias} ${label}`, onchange(e) {
        writeMeta(alias, key, e.target.value === "" ? undefined : e.target.value === "true");
      } },
        h("option", { value: "", selected: value === undefined }, "推导"),
        h("option", { value: "true", selected: value === true }, "是"),
        h("option", { value: "false", selected: value === false }, "否"));
      return h("label", { class: "inline" }, label, select);
    };
    const numberControl = (alias: string, key: string, label: string, path: "limit" | "cost") => {
      const parent = readMeta(alias, path);
      const value = isObj(parent) ? parent[key] : undefined;
      return h("label", { class: "inline" }, label, h("input", { type: "number", min: 0, step: "any", value: typeof value === "number" ? value : "", placeholder: "推导", "aria-label": `${alias} ${label}`, oninput(e) {
        const raw = e.target.value.trim();
        const previous = isObj(readMeta(alias, path)) ? clone(readMeta(alias, path)) : {};
        if (raw === "") delete previous[key]; else previous[key] = Number(raw);
        writeMeta(alias, path, Object.keys(previous).length ? previous : undefined);
      } }));
    };
    const listControl = (alias: string, key: "input" | "output", label: string) => {
      const parent = readMeta(alias, "modalities");
      const value = isObj(parent) && Array.isArray(parent[key]) ? parent[key].join(", ") : "";
      return h("label", { class: "inline" }, label, h("input", { type: "text", value, placeholder: "推导", "aria-label": `${alias} ${label}`, onchange(e) {
        const items = e.target.value.split(",").map((item) => item.trim()).filter(Boolean);
        const previous = isObj(readMeta(alias, "modalities")) ? clone(readMeta(alias, "modalities")) : {};
        if (items.length) previous[key] = items; else delete previous[key];
        writeMeta(alias, "modalities", Object.keys(previous).length ? previous : undefined);
        touch();
      } }));
    };
    const jsonControl = (alias: string, key: "options" | "variants") => {
      const value = readMeta(alias, key);
      return h("textarea", { rows: 3, spellcheck: "false", placeholder: "推导；留空清除", "aria-label": `${alias} ${key}`, value: value === undefined ? "" : JSON.stringify(value, null, 2), onchange(e) {
        const raw = e.target.value.trim();
        if (!raw) { writeMeta(alias, key, undefined); return; }
        try {
          const parsed = JSON.parse(raw);
          if (!isObj(parsed)) throw new Error("必须是对象");
          writeMeta(alias, key, parsed);
        } catch (error) { showStatus(`${alias}.${key}：${(error as Error).message}`, "error"); e.target.value = value === undefined ? "" : JSON.stringify(value, null, 2); }
      } });
    };

    const cards = aliases.map((alias) => {
      const candidates = derived[alias];
      const override = metadata[alias];
      const effectiveProtocol = readMeta(alias, "protocol") ?? candidates?.protocols[0] ?? "responses";
      const protocolValue = readMeta(alias, "protocol");
      const nameValue = readMeta(alias, "name");
      const status = candidates
        ? `由 ${candidates.providers.join(" → ")} 提供 · 对外协议 ${effectiveProtocol}${candidates.protocols.length > 1 ? `（上游协议：${candidates.protocols.join("、")}）` : ""}`
        : "暂不生效：当前没有供应商提供这个别名";
      return h("details", { class: "card collapsible", open: isObj(override) },
        h("summary", {}, h("strong", {}, alias), h("span", { class: "hint" }, ` · ${candidates ? (override ? "已覆盖声明" : "推导声明") : "暂不生效"}`)),
        h("p", { class: "hint" }, status),
        h("div", { class: "grid" },
          h("label", { class: "inline" }, "对外协议", h("select", { "aria-label": `${alias} 对外协议`, onchange(e) { writeMeta(alias, "protocol", e.target.value === "" ? undefined : e.target.value); renderMain(); } },
            h("option", { value: "", selected: protocolValue === undefined }, `推导（${candidates?.protocols[0] ?? "responses"}）`),
            L.PROTOCOLS.map((protocol) => h("option", { value: protocol, selected: protocolValue === protocol }, protocol)))),
          h("label", { class: "inline" }, "显示名称", h("input", { type: "text", value: typeof nameValue === "string" ? nameValue : "", placeholder: "推导", "aria-label": `${alias} 显示名称`, oninput(e) { writeMeta(alias, "name", textOf(e.target)); } })),
          boolControl(alias, "tool_call", "工具调用"), boolControl(alias, "reasoning", "推理"),
          boolControl(alias, "temperature", "温度参数"), boolControl(alias, "attachment", "附件"),
          numberControl(alias, "context", "上下文限额", "limit"), numberControl(alias, "output", "输出限额", "limit"),
          listControl(alias, "input", "输入模态"), listControl(alias, "output", "输出模态"),
          numberControl(alias, "input", "输入费用", "cost"), numberControl(alias, "output", "输出费用", "cost")),
        h("div", { class: "stack" },
          h("label", { class: "inline" }, "options", jsonControl(alias, "options")),
          h("label", { class: "inline" }, "variants", jsonControl(alias, "variants")),
          isObj(override) ? h("div", {}, h("button", { type: "button", class: "secondary small", onclick: () => resetMeta(alias) }, "恢复推导声明")) : null));
    });

    const addAlias = h("input", { type: "text", placeholder: "公开模型别名", "aria-label": "新增覆盖的公开模型别名", spellcheck: "false" });
    const addOverride = () => {
      const alias = addAlias.value.trim();
      if (!alias) return;
      const target = takeoverObject(true);
      const bucket = isObj(target.metadata) ? target.metadata : (target.metadata = {});
      if (!isObj(bucket[alias])) bucket[alias] = {};
      addAlias.value = "";
      renderMain(); touch();
    };

    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "路由管理"), h("p", { class: "intro" }, "接管路由只向 Magpie 注册一个供应商：模型列表从所有启用上游推导，按供应商优先级和具体 key 调度，必要时转换协议。"))),
      notices,
      collapsibleCard("routes:takeover", "接管路由", "开启后只向 Magpie 注册固定 ID 为 advanced-provider 的一个供应商，由服务按下方优先级调度；关闭后恢复每个供应商独立注册。",
        h("div", { class: "grid" },
          h("div", { class: "field" },
            h("div", { class: "field-head" }, h("label", {}, "启用接管路由")),
            h("select", { "aria-label": "启用接管路由", onchange(e) {
              takeoverObject(true).enabled = e.target.value === "true";
              touch();
            } },
              h("option", { value: "true", selected: takeover.enabled === true }, "开启"),
              h("option", { value: "false", selected: takeover.enabled !== true }, "关闭")),
            h("p", { class: "hint" }, "关闭后恢复每个供应商独立注册。开启后会话优先固定到具体 key，失败时回退并在成功后改绑。"),
            takeoverError)), { open: true }),
      collapsibleCard("routes:order", "路由优先级", "拖动或使用按钮调整启用供应商的优先级。模型由多个供应商提供时按此顺序尝试；会话已绑定的 key 优先于这里的新顺序。调整只写 global.takeoverRouting.order，保存后生效。",
        [announcement,
          rows.length ? h("div", { class: "stack route-list" }, rows) : h("p", { class: "hint" }, "暂无启用的供应商。"),
          disabledIds.length ? h("p", { class: "hint" }, `已禁用并跳过：${disabledIds.join("、")}`) : null], { open: true }),
      collapsibleCard("routes:declaration", "对外声明", "公开模型清单只来自各上游的模型别名，不在这里增删模型。以下字段仅覆盖向 Magpie 声明的元数据；留空或选择“推导”使用最高优先级候选上游的声明。没有候选上游的覆盖会保留但暂不生效。",
        [h("div", { class: "grid" },
          h("label", { class: "inline" }, "公开供应商名称", h("input", { type: "text", value: typeof providerMeta.name === "string" ? providerMeta.name : "", placeholder: "高级供应商", "aria-label": "公开供应商名称", oninput(e) { setProviderMeta(textOf(e.target)); } }))),
          h("div", { class: "model-toolbar" }, addAlias, h("button", { type: "button", class: "ghost", onclick: addOverride }, "添加或编辑别名覆盖")),
          cards.length ? h("div", { class: "stack" }, cards) : h("p", { class: "hint" }, "暂无已知模型别名；仍可先添加覆盖，等上游提供该别名后生效。")], { open: true }));
  }

  // ---------- Telegram Accounts ----------
  function renderTelegram() {
    const layer: PageObject = state.options.global ??= {};
    const ctx: PageContext = { kind: "global", layer, set: (path, value) => setPath(layer, path, value), inherited: {} };
    errorSlots = new Map();
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "Telegram Accounts"), h("p", { class: "intro" }, "供支持 Telegram 的预设和自定义签到使用的个人账号。所有账号共用一套应用凭据，登录会话只保存在服务本机。"))),
      notices,
      collapsibleCard("telegram:credentials", "应用凭据与账号", "从 my.telegram.org 获取应用凭据。代理使用服务进程的 ALL_PROXY、HTTPS_PROXY 或 HTTP_PROXY 设置（按此顺序）；修改后需重启服务。",
        telegramAccountsField(ctx, { path: ["telegramAccounts"], label: "应用凭据与账号" }), { open: true }));
  }

  function renderMain() {
    for (const row of telegramRows) row.stop();
    telegramRows.length = 0;
    refreshGlobalCredentials = undefined;
    checkinRows.clear();
    renderVersion++;
    ensureSelection();
    const top = main.scrollTop, y = window.scrollY;
    if (state.sel.kind === "json") renderJson();
    else if (state.sel.kind === "routes") renderRoutes();
    else if (state.sel.kind === "telegram") renderTelegram();
    else renderForm(state.sel);
    main.scrollTop = top;
    if (y) window.scrollTo(0, y);
  }

  // ---------- 保存 / 还原 ----------
  async function syncHost() {
    showStatus("服务已即时应用，正在同步当前 Magpie…");
    try {
      const reloaded = await globalThis.AutocompactHost.reload();
      pendingSync = false;
      showStatus(reloaded ? "服务已即时应用，当前 Magpie 已同步。" : "服务已保存；请手动重新加载 Magpie。", "ok");
    } catch (error) {
      pendingSync = true;
      showStatus(`服务已保存并即时应用；宿主同步失败：${(error as Error).message ?? error}。请重试宿主同步。`, "error");
    }
  }
  async function save() {
    if (!revision || saving) return;
    if (pendingSync) {
      saving = true;
      touch();
      try { await syncHost(); } finally { saving = false; touch(); }
      return;
    }
    if (state.sel.kind === "json" && !applyJson()) return;
    touch();
    if (state.errors.length) {
      const first = state.errors[0];
      showStatus(`有 ${state.errors.length} 个问题，无法保存：${first.scope === "root" ? "" : first.scope.replace(/^[a-z]+:?/, "") + " · "}${first.field ? first.field + " " : ""}${first.message}`, "error");
      const cut = first.scope.indexOf(":"), kind = cut < 0 ? first.scope : first.scope.slice(0, cut), name = cut < 0 ? "" : first.scope.slice(cut + 1);
      if (kind !== "root" && state.sel.kind !== "json" && scopeOf(state.sel) !== first.scope) select(kind === "global" ? { kind } : { kind: kind as PageEntryKind, name });
      return;
    }
    const payload = pruned(state.options);
    const draft = JSON.stringify(state.options);
    const jsonDraft = state.sel.kind === "json" ? state.jsonText : undefined;
    const importedPort = Object.hasOwn(state.options, "pagePort");
    saving = true;
    touch();
    showStatus("正在保存…");
    try {
      const saved = await configRequest("set", { options: payload, revision });
      revision = saved.revision;
      state.saved = JSON.stringify(pruned(saved.options));
      const edited = JSON.stringify(state.options) !== draft || (state.sel.kind === "json" && state.jsonText !== jsonDraft);
      if (!edited) {
        state.options = clone(saved.options);
        ensureSelection();
        if (state.sel.kind === "json") state.jsonText = JSON.stringify(pruned(state.options), null, 2);
        renderMain();
      }
      if (saved.registrationChanged) {
        pendingSync = true;
        touch();
        await syncHost();
      } else showStatus("服务已保存并即时应用。", "ok");
      if (edited || importedPort) showStatus(`${status.textContent}${edited ? "当前新草稿尚未保存。" : ""}${importedPort ? portWarning : ""}`, status.className);
    } catch (error) {
      showStatus(`保存失败：${(error as Error).message ?? error}`, "error");
    } finally {
      saving = false;
      touch();
    }
  }
  async function migrateAndSave() {
    if (!revision || saving) return;
    if (state.sel.kind === "json" && !applyJson()) return;
    try {
      const result = L.migrateLegacyCheckinCredentials(state.options);
      state.options = result.options;
      if (state.sel.kind === "json") state.jsonText = JSON.stringify(state.options, null, 2);
      renderMain(); touch();
      showStatus(`已迁移 ${result.accounts} 个 API key 账号的签到凭据，正在保存…`);
      await save();
    } catch (error) {
      showStatus(`迁移失败：${(error as Error).message ?? error}`, "error");
    }
  }
  async function revert() {
    state.options = JSON.parse(state.saved);
    if (state.sel.kind === "json") state.jsonText = JSON.stringify(state.options, null, 2);
    showStatus(pendingSync ? "服务已保存，仍需重试宿主同步。" : "", pendingSync ? "error" : "");
    renderMain(); touch();
  }

  saveButton.addEventListener("click", save);
  revertButton.addEventListener("click", revert);
  migrateButton.addEventListener("click", migrateAndSave);
  addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (!saveButton.disabled) save(); } });
  addEventListener("beforeunload", (e) => { if (dirtyNow()) { e.preventDefault(); e.returnValue = ""; } });
  addEventListener("magpie-hide", () => { for (const row of telegramRows) row.pause(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) for (const row of telegramRows) row.pause(); });
  addEventListener("pagehide", () => { for (const row of telegramRows) row.stop(); });
  addEventListener("pageshow", (e) => { if (e.persisted) { renderMain(); touch(); } });

  try {
    const loaded = await configRequest("get", {});
    state.options = clone(loaded.options);
    revision = loaded.revision;
    state.saved = JSON.stringify(pruned(state.options));
  } catch (error) {
    showStatus(`读取配置失败：${(error as Error).message ?? error}`, "error");
    saveButton.disabled = true;
    return;
  }
  async function refreshDiscovered() {
    if (!pageToken) return;
    try {
      const response = await fetch("api/takeover/catalog", { method: "POST", credentials: "omit", redirect: "error",
        headers: { "Content-Type": "application/json", "X-Page-Token": pageToken }, body: "{}" });
      if (!response.ok) return;
      const reply = await response.json();
      if (!isObj(reply) || !isObj(reply.models)) return;
      const next: typeof discoveredCatalog = {};
      for (const [alias, info] of Object.entries(reply.models)) {
        if (!isObj(info) || !Array.isArray(info.providers) || !Array.isArray(info.protocols)) continue;
        next[alias] = { providers: info.providers.filter((id: unknown): id is string => typeof id === "string"),
          protocols: info.protocols.filter((protocol: unknown): protocol is string => typeof protocol === "string") };
      }
      if (JSON.stringify(next) !== JSON.stringify(discoveredCatalog)) {
        discoveredCatalog = next;
        if (state.sel.kind === "routes") { renderMain(); touch(); }
      }
    } catch { /* 页面仍可使用静态模型声明编辑覆盖。 */ }
  }
  const firstProvider = Object.keys(isObj(state.options.providers) ? state.options.providers : {})[0];
  state.sel = firstProvider ? { kind: "provider", name: firstProvider } : { kind: "global" };
  renderMain();
  touch();
})().catch((error) => {
  const status = document.getElementById("status");
  if (status) {
    status.textContent = `页面初始化失败：${(error as Error).message ?? error}`;
    status.className = "error";
  }
});
