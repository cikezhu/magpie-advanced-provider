// 页面外壳：配置状态、提示、顶栏状态、校验、侧边栏与新建/删除/重命名。
globalThis.AutocompactShell = function (deps: PageShellDeps): PageShell {
  const { L, elements, pageToken, reopenPage, applyJson, refreshDiscovered, renderMain } = deps;
  const { ID_RE, isObj, clone, getPath, setPath, renameKey, asList, mergedFor, validateAll } = L;
  const { sidebar, main, status, save: saveButton, revert: revertButton, migrate: migrateButton, restart: restartButton, notices } = elements;
  const { h, fill } = globalThis.AutocompactKit;
  const state: PageState = { options: {}, saved: "", sel: { kind: "global" }, errors: [], jsonText: "", open: new Map() };
  const slots = { current: new Map<string, HTMLSpanElement>() };
  const holders = {
    renderVersion: 0,
    discoveredCatalog: {} as Record<string, { providers: string[]; protocols: string[] }>,
    revision: undefined as string | undefined,
    saving: false,
    pendingSync: false,
    refreshGlobalCredentials: undefined as (() => void) | undefined,
  };
  const stash = new WeakMap<PageObject, PageDraft>();
  const checkinRows = new Map<HTMLButtonElement, (dirty: boolean) => void>();
  const checkinFlights = new Set<string>();
  const checkinResults = new Map<string, { text: string; failed: boolean }>();
  const telegramRows: PageTelegramControl[] = [];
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
  const scopeOf = (sel: PageSelection): PageScope => (sel.kind === "global" || sel.kind === "routes" || sel.kind === "telegram" || sel.kind === "overview" ? "global" : sel.kind === "template" ? `template:${sel.name}` : sel.kind === "provider" ? `provider:${sel.name}` : "root");
  function layerOf(sel: PageSelection) {
    const o = state.options;
    if (sel.kind === "global" || sel.kind === "telegram") return (o.global ??= {});
    if (sel.kind === "template") return o.templates?.[sel.name];
    if (sel.kind === "provider") return o.providers?.[sel.name];
    return undefined;
  }
  function ensureSelection() {
    if (state.sel.kind !== "json" && state.sel.kind !== "routes" && state.sel.kind !== "telegram" && state.sel.kind !== "overview" && !layerOf(state.sel)) state.sel = { kind: "global" };
  }

  // ---------- 变更与校验 ----------

  function touch() {
    state.errors = validateAll(state.options);
    for (const [key, slot] of slots.current) {
      const found = state.errors.filter((e) => e.scope === scopeOf(state.sel) && (e.field === key || e.field.startsWith(`${key}.`)));
      const messages = found.map((e) => e.message);
      slot.textContent = messages.join("；");
      slot.parentElement?.classList.toggle("invalid", messages.length > 0);
    }
    renderSidebar();
    const dirty = dirtyNow();
    if (telegramRows.length) {
      const unavailable = dirty || !holders.revision || state.errors.some((error) => error.scope === "global" && error.field === "telegramAccounts")
        ? "请先保存配置" : pageToken() ? "" : reopenPage;
      for (const row of telegramRows) row.update(unavailable);
    }
    for (const update of checkinRows.values()) update(dirty);
    saveButton.disabled = !holders.revision || holders.saving || (!dirty && !holders.pendingSync);
    saveButton.textContent = holders.pendingSync ? "重试宿主同步" : "保存";
    revertButton.disabled = !holders.revision || !dirty;
    migrateButton.hidden = !L.hasLegacyCheckinCredentials(state.options);
    migrateButton.disabled = !holders.revision || holders.saving || migrateButton.hidden;
    restartButton.disabled = !holders.revision || holders.saving;
    renderNotices();
    if (!dirty && !holders.pendingSync && status.className === "") showStatus("");
  }

  const dirtyNow = () => {
    if (!holders.revision) return false;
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
      item({ kind: "overview" }, "概览"),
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
    state.options.providers[id] = { name: "新供应商" };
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

  return {
    state, telegramRows, stash, checkinRows, checkinFlights, checkinResults, notices, portWarning,
    showStatus, layerOf, ensureSelection, touch, dirtyNow, pruned, errorsFor, scopeOf, renderSidebar, select, uniqueName, armed, renderNotices, addTemplate, addProvider, duplicateProvider, removeEntry, renameEntry, collapsibleCard,
    get errorSlots() { return slots.current; }, set errorSlots(value: Map<string, HTMLSpanElement>) { slots.current = value; },
    get revision() { return holders.revision; }, set revision(value) { holders.revision = value; },
    get saving() { return holders.saving; }, set saving(value) { holders.saving = value; },
    get pendingSync() { return holders.pendingSync; }, set pendingSync(value) { holders.pendingSync = value; },
    get renderVersion() { return holders.renderVersion; }, set renderVersion(value) { holders.renderVersion = value; },
    get discoveredCatalog() { return holders.discoveredCatalog; }, set discoveredCatalog(value) { holders.discoveredCatalog = value; },
    get refreshGlobalCredentials() { return holders.refreshGlobalCredentials; }, set refreshGlobalCredentials(value) { holders.refreshGlobalCredentials = value; },
  };
};
