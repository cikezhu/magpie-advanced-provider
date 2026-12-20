// 表单布局与渲染：全局/模板/供应商三层的分区、聚合配置卡、标识卡与页内导航。
globalThis.AutocompactForm = function (deps: PageFormDeps): PageForm {
  const { L, h, fill, getPath, setPath, mergedFor, modelsField, layerOf, errorsFor, scopeOf, renameEntry, duplicateProvider, removeEntry, armed, setSlots, urlOrKeyField, keyConfigField, headersField, promptField, templatesField, checkinField, telegramAccountsField, simple } = deps;
  const { isObj } = L;
  // ---------- 表单布局 ----------
  const B = (path: string[], label: string, hint: string, extra: { def?: boolean; disabled?: boolean; rerender?: boolean } = {}): PageBasicField => ({ type: "bool", path, label, hint, ...extra });
  function sections(ctx: PageContext, protocol?: PageProtocol): PageSection[] {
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
      { title: "搜索与传输", desc: "联网搜索能力与 Responses WebSocket 传输。", collapsed: true, fields: [
        B(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
        B(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: responsesOnly() }),
        B(["enableWebSocket"], "WebSocket 传输", "仅 responses；上游推理改用 Responses WebSocket（文本帧 response.create），失败按回退策略重试。", { def: false, disabled: responsesOnly() }),
      ] },
      { title: "诊断与存储", desc: "诊断日志与对话状态目录。", collapsed: true, fields: [
        B(["diagnostics"], "诊断日志", "将请求结构和压缩结果写入独立服务日志，不记录正文或凭据。显式启动时查看服务终端输出；自动启动不写入 Magpie 日志，排查时请手动运行 npm run service。", { def: false }),
        { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；同一供应商的后续账号自动使用子目录。留空使用默认位置。" },
      ] },
    ];
  }

  function renderField(ctx: PageContext, def: PageFormField) {
    switch (def.type) {
      case "urls": return urlOrKeyField(ctx, def);
      case "keyConfig": return keyConfigField(ctx, def);
      case "headers": return headersField(ctx, def);
      case "prompt": return promptField(ctx, def);
      case "templates": return templatesField(ctx, def);
      case "models": return deps.modelsField(ctx, def);
      case "checkin": return checkinField(ctx, def);
      case "telegramAccounts": return telegramAccountsField(ctx, def);
      default: return simple(ctx, def);
    }
  }

  function renderForm(selection: PageFormSelection) {
    const { kind, name } = selection;
    const layer = deps.layerOf(selection)!;
    const provider = kind === "provider";
    const ctx: PageContext = { kind, layer, name, set: (path, value) => setPath(layer, path, value), inherited: provider ? mergedFor(deps.state.options, { templates: layer.templates }) : kind === "template" ? mergedFor(deps.state.options, {}) : {} };
    const protocol = provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? ctx.inherited.protocol);
    const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : (layer.name || name);
    const intro = kind === "global" ? "所有供应商共用的默认值，供应商或模板中的同名选项优先。"
      : kind === "template" ? "可复用的配置片段，由供应商引用。"
      : `供应商 ID：${name}`;
    const identityRow = kind === "global" ? null : h("div", { class: "field wide" },
      h("div", { class: "field-head" }, h("label", {}, kind === "provider" ? "供应商 ID" : "模板名称")),
      h("input", { type: "text", value: name, spellcheck: "false", onchange: (e) => deps.renameEntry(kind as PageEntryKind, name!, e.target.value, e.target) }),
      h("p", { class: "hint" }, kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用它的供应商。"),
      h("span", { class: "error-text", role: "alert" }));
    const actions = kind === "provider" ? [h("button", { type: "button", class: "secondary", onclick: () => deps.duplicateProvider(name) }, "复制"), deps.armed("删除", () => deps.removeEntry(kind, name))]
      : kind === "template" ? [deps.armed("删除", () => deps.removeEntry(kind, name))] : [];
    setSlots(new Map());
    const defs = sections(ctx, protocol);
    const scopeErrors = deps.errorsFor(deps.scopeOf(deps.state.sel));
    const ids = defs.map((_, i) => `sec-${i}`);
    // 折叠卡片：用户手动展开/收起优先；否则有已填写的值或校验问题时自动展开。
    const sectionOpen = (s: PageSection) => scopeErrors.some((e) => s.fields.some((f) => e.field.startsWith(f.path.join("."))))
      || (deps.state.open.has(s.title) ? deps.state.open.get(s.title) : s.fields.some((f) => getPath(layer, f.path) !== undefined));
    const jump = (index: number) => {
      const el = document.getElementById(ids[index]);
      if (!el) return;
      if (el.tagName === "DETAILS") (el as HTMLDetailsElement).open = true;
      el.scrollIntoView();
    };
    const body = (s: PageSection) => [s.note ? h("p", { class: "hint warn" }, s.note) : null, h("div", { class: "grid" }, s.fields.map((f) => renderField(ctx, f)))];
    const card = (s: PageSection, index: number) => deps.collapsibleCard(`${selection.kind}:${s.title}`, s.title, s.desc, body(s), { id: ids[index], open: sectionOpen(s) && !s.collapsed, summary: h("summary", {}, h("h3", {}, s.title), s.desc ? h("p", { class: "card-desc" }, s.desc) : null) });
    fill(deps.main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, title), h("p", { class: "intro" }, intro)), h("div", { class: "actions" }, actions)),
      identityRow ? deps.collapsibleCard(`${selection.kind}:identity`, kind === "provider" ? "标识" : "名称", undefined, h("div", { class: "grid" }, identityRow), { open: true }) : null,
      deps.notices,
      h("nav", { class: "jump", "aria-label": "页内导航" }, defs.map((s, index) => h("button", { type: "button", class: "chip-link", onclick: () => jump(index) }, s.title))),
      ...defs.map(card));
  }

  return { renderForm, renderField };
};
