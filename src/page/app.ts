(async function init() {
  const L = globalThis.AutocompactLogic;
  const clone = L.clone, isObj = L.isObj;
  const { h, fill } = globalThis.AutocompactKit;

  const $ = (id: string) => document.getElementById(id) as HTMLElement;
  const elements = {
    sidebar: $("sidebar"), main: $("main"), status: $("status") as HTMLOutputElement,
    save: $("save") as HTMLButtonElement, revert: $("revert") as HTMLButtonElement, migrate: $("migrate") as HTMLButtonElement, restart: $("restart") as HTMLButtonElement,
    notices: h("div", { class: "stack config-notices" }),
  };
  const { sidebar, main, status, save: saveButton, revert: revertButton, migrate: migrateButton, restart: restartButton, notices } = elements;
  let pageToken = document.querySelector?.<HTMLMetaElement>('meta[name="page-token"]')?.content;
  const reopenPage = "配置页已失效，请刷新页面";
  const connectionError = "无法连接配置服务，请刷新页面";

  function wait(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  async function fetchPageToken(): Promise<string | undefined> {
    try {
      const response = await fetch("index.html", { credentials: "omit", redirect: "error", cache: "no-store" });
      if (!response.ok) { await response.body?.cancel(); return undefined; }
      const html = await response.text();
      return /<meta\b[^>]*\bname="page-token"[^>]*\bcontent="([^"]*)"/.exec(html)?.[1];
    } catch { return undefined; }
  }

  // Magpie 重新加载插件宿主（如切换配置页）会替换受管服务并轮换页面令牌；旧页面按需重新读取同一页面的令牌。
  async function refreshPageToken(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = await fetchPageToken();
      if (next) { pageToken = next; return; }
      if (attempt < 2) await wait(150);
    }
  }

  // 主动重启后等待新服务发布新页面令牌，最多 20 秒。
  async function waitForService(): Promise<boolean> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const next = await fetchPageToken();
      if (next && next !== pageToken) { pageToken = next; return true; }
      if (Date.now() >= deadline) return false;
      await wait(150);
    }
  }

  async function pageFetch(path: string, body: unknown, options: { keepalive?: boolean } = {}): Promise<Response> {
    const send = () => fetch(path, {
      method: "POST", credentials: "omit", redirect: "error", ...(options.keepalive ? { keepalive: true } : {}),
      headers: { "Content-Type": "application/json", "X-Page-Token": pageToken ?? "" }, body: JSON.stringify(body),
    });
    const response = await send();
    if (response.status !== 403) return response;
    let error: unknown;
    try { error = (await response.clone().json())?.error; } catch { error = undefined; }
    if (error !== reopenPage) return response;
    await refreshPageToken();
    return send();
  }

  async function configRequest(action: "get" | "set", body: PageObject): Promise<{ options: PageOptions; revision: string; registrationChanged: boolean }> {
    if (!pageToken) await refreshPageToken();
    if (!pageToken) throw new Error(reopenPage);
    let response: Response;
    let reply: unknown;
    try {
      response = await pageFetch(`api/config/${action}`, body);
      reply = await response.json();
    } catch { throw new Error(connectionError); }
    if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : connectionError);
    if (!isObj(reply) || !isObj(reply.options) || typeof reply.revision !== "string" || !reply.revision) throw new Error(connectionError);
    if (action === "set" && typeof reply.registrationChanged !== "boolean") throw new Error(connectionError);
    return { options: reply.options, revision: reply.revision, registrationChanged: reply.registrationChanged === true };
  }

  // 各脚本共享的状态通过外壳对象传递；用 getter/setter 保持与原始单文件一致的读写语义。
  let shell: PageShell;
  const api: { json?: PageJson } = {};
  const setSlots = (slots: Map<string, HTMLSpanElement>) => { shell.errorSlots = slots; };
  const getSlots = () => shell.errorSlots;
  let overviewTimer: ReturnType<typeof setInterval> | undefined;
  let overviewRange: "today" | "7d" | "30d" = "30d";
  function renderOverview() {
    const version = shell.renderVersion;
    const content = h("div", { class: "overview-content", role: "status", "aria-live": "polite" }, "正在读取账号状态…");
    const detailDialog = h("dialog", { class: "overview-error-dialog", "aria-labelledby": "overview-error-title" });
    const showErrorDetail = (error: PageObject) => {
      const title = typeof error.message === "string" ? error.message : "余额查询失败";
      const rawContent = error.responseContent;
      const body = typeof rawContent === "string" && rawContent ? rawContent : "（上游没有返回响应内容）";
      fill(detailDialog, h("div", { class: "overview-error-dialog-head" }, h("h3", { id: "overview-error-title" }, title),
        h("button", { type: "button", class: "secondary small", onclick: () => detailDialog.close() }, "关闭")),
        h("pre", { class: "overview-error-content" }, body));
      if (!detailDialog.open) detailDialog.showModal();
    };
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const response = await pageFetch("api/overview", {});
        const reply = await response.json();
        if (!response.ok || !isObj(reply) || !Array.isArray(reply.accounts)) throw new Error(isObj(reply) ? reply.error : "概览读取失败");
        if (shell.state.sel.kind !== "overview" || shell.renderVersion !== version) return;
        const accounts = reply.accounts.filter((item: unknown) => isObj(item) && typeof item.providerId === "string" && typeof item.keyId === "string");
        const cards = accounts.map((account: PageObject) => {
          const bucketMs = 30 * 60 * 1000;
          const dayCount = overviewRange === "today" ? 1 : overviewRange === "7d" ? 7 : 30;
          const bucketCount = dayCount * 48;
          const now = new Date();
          const firstBucket = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayCount + 1).getTime();
          const byBucket = new Map<number, { success: number; failure: number }>();
          const history = Array.isArray(account.history) ? account.history.filter((sample: unknown) => isObj(sample) && typeof sample.at === "number" && typeof sample.successCount === "number" && typeof sample.failureCount === "number" && sample.at >= firstBucket && sample.at < firstBucket + bucketCount * bucketMs) : [];
          for (const sample of history) {
            const start = Math.floor(sample.at / bucketMs) * bucketMs;
            const counts = byBucket.get(start) ?? { success: 0, failure: 0 };
            counts.success += sample.successCount; counts.failure += sample.failureCount; byBucket.set(start, counts);
          }
          const successSeries: number[] = [], failureSeries: number[] = [];
          for (let index = 0; index < bucketCount; index++) {
            const counts = byBucket.get(firstBucket + index * bucketMs);
            successSeries.push(counts?.success ?? 0); failureSeries.push(counts?.failure ?? 0);
          }
          const successes = successSeries.reduce((sum, count) => sum + count, 0);
          const failures = failureSeries.reduce((sum, count) => sum + count, 0);
          const maxCount = Math.max(...successSeries, ...failureSeries, 1);
          const scaleMax = Math.max(4, Math.ceil(maxCount / 4) * 4);
          const plotX = (index: number) => 36 + index * 260 / (bucketCount - 1);
          const plotY = (count: number) => 78 - count * 68 / scaleMax;
          const points = (series: number[]) => series.map((count, index) => `${plotX(index).toFixed(2)},${plotY(count).toFixed(2)}`).join(" ");
          const dates = [0, Math.floor((bucketCount - 1) / 2), bucketCount - 1].map(index => firstBucket + index * bucketMs);
          const dateLabel = (at: number) => overviewRange === "today" ? new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : new Date(at).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
          const chartPeriod = overviewRange === "today" ? "当天" : overviewRange === "7d" ? "近7天" : "近30天";
          const chartLabel = `${chartPeriod}（每点30分钟）：成功 ${successes} 次，失败 ${failures} 次`;
          const checkin = isObj(account.checkin) ? account.checkin : {};
          const lastCheckin = isObj(checkin.result) ? `${["claimed", "done"].includes(checkin.result.outcome) ? "已签到" : checkin.result.outcome}${checkin.result.message ? `：${checkin.result.message}` : ""}` : checkin.eligible ? "尚未查询签到状态" : checkin.enabled ? "未配置签到凭据" : "未启用签到";
          const renderBalance = (result: PageObject) => {
            const windows = Array.isArray(result.windows) ? result.windows : [];
            const errors = Array.isArray(result.results) ? result.results.filter((entry: unknown) => isObj(entry) && isObj(entry.error)).map((entry: PageObject) => entry.error) : [];
            return [...windows.map((window: PageObject) => h("p", { class: "hint" }, `${window.name}: ${window.balance}`)),
              ...errors.map((error: PageObject) => h("div", { class: "overview-balance-error" },
                h("p", { class: "error-text" }, typeof error.message === "string" ? error.message : "余额查询失败"),
                h("button", { type: "button", class: "link overview-error-expand", onclick: () => showErrorDetail(error) }, "展开详情"))),
              !windows.length && !errors.length && result.error ? [h("p", { class: "error-text" }, result.error)] : [],
              !windows.length && !errors.length && !result.error ? [h("p", { class: "hint" }, "暂无余额数据")] : []];
          };
          const balanceValues = h("div", { class: "overview-balance-values" }, renderBalance(isObj(account.usage) ? account.usage : {}));
          const refreshBalance = h("button", { type: "button", class: "icon-button", title: `刷新 ${account.accountName} 余额`, "aria-label": `刷新 ${account.accountName} 余额`, onclick: async (event: Event) => {
            const target = event.currentTarget as HTMLButtonElement;
            if (target.disabled) return;
            target.disabled = true; target.className = "icon-button spinning";
            try {
              const response = await pageFetch("api/usage/refresh", { revision: shell.revision, providerId: account.providerId, keyId: account.keyId });
              const result = await response.json();
              if (!response.ok || !isObj(result)) throw new Error(isObj(result) && typeof result.error === "string" ? result.error : "余额刷新失败");
              fill(balanceValues, renderBalance(isObj(result) ? result : {}));
            } catch (error) { shell.showStatus(`余额刷新失败：${(error as Error).message}`, "error"); }
            finally { target.disabled = false; target.className = "icon-button"; }
          } }, "↻");
          const button = h("button", { type: "button", class: "secondary small", disabled: !checkin.eligible, onclick: async (event: Event) => {
            const target = event.currentTarget as HTMLButtonElement;
            target.disabled = true; target.textContent = "正在签到…";
            try {
              const result = await pageFetch("api/checkin/run", { revision: shell.revision, providerId: account.providerId, keyId: account.keyId });
              const body = await result.json();
              if (!result.ok) throw new Error(isObj(body) && typeof body.error === "string" ? body.error : "签到失败");
              await refresh();
            } catch (error) { target.disabled = !checkin.eligible; target.textContent = "立即签到"; shell.showStatus(`签到失败：${(error as Error).message}`, "error"); }
          } }, "立即签到");
          button.setAttribute("aria-label", `${account.accountName} 立即签到`);
          const graph = h("div", { class: "health-chart", role: "img", "aria-label": chartLabel });
          const grid = [0, 1, 2, 3].map(index => {
            const y = 10 + index * 68 / 3;
            const label = Math.round(scaleMax * (3 - index) / 3);
            return `<line class="health-grid" x1="36" y1="${y.toFixed(2)}" x2="296" y2="${y.toFixed(2)}"/><text class="health-axis-label" x="31" y="${(y + 3).toFixed(2)}" text-anchor="end">${label}</text>`;
          }).join("");
          const xLabels = dates.map((at, index) => `<text class="health-axis-label" x="${plotX(index * (bucketCount - 1) / 2).toFixed(2)}" y="104" text-anchor="${index === 0 ? "start" : index === 2 ? "end" : "middle"}">${dateLabel(at)}</text>`).join("");
          graph.innerHTML = `<svg viewBox="0 0 300 112" preserveAspectRatio="none" aria-hidden="true">${grid}<line class="health-axis" x1="36" y1="10" x2="36" y2="78"/><line class="health-axis" x1="36" y1="78" x2="296" y2="78"/>${xLabels}<polyline class="health-line success" points="${points(successSeries)}"/><polyline class="health-line failure" points="${points(failureSeries)}"/><circle class="health-point success" cx="${plotX(bucketCount - 1).toFixed(2)}" cy="${plotY(successSeries.at(-1)!)}" r="2.2"/><circle class="health-point failure" cx="${plotX(bucketCount - 1).toFixed(2)}" cy="${plotY(failureSeries.at(-1)!)}" r="2.2"/></svg>`;
          const legend = h("div", { class: "health-legend" },
            h("span", { class: "success" }, `成功 ${successes}`), h("span", { class: "failure" }, `失败 ${failures}`));
          return h("article", { class: "overview-account" },
            h("div", { class: "overview-account-head" }, h("div", {}, h("h3", {}, account.accountName ?? account.keyId), h("p", { class: "hint" }, `${account.providerName ?? account.providerId} · ${account.keyId}`)), h("span", { class: "account-state" }, successes + failures ? `${chartPeriod}有请求` : `${chartPeriod}无请求`)),
            graph, legend,
            h("div", { class: "overview-meta" }, h("div", { class: "overview-checkin" }, h("strong", {}, "签到状态"), h("p", { class: "hint" }, lastCheckin), button),
              h("div", { class: "overview-balance" }, h("div", { class: "overview-balance-head" }, h("strong", {}, "余额"), refreshBalance), balanceValues)));
        });
        fill(content, cards.length ? h("div", { class: "overview-grid" }, cards) : h("div", { class: "card overview-empty" }, h("h3", {}, "还没有可监控的账号"), h("p", { class: "hint" }, "先添加并启用供应商账号；状态会在请求经过插件后自动记录。")));
      } catch (error) {
        if (shell.state.sel.kind === "overview" && shell.renderVersion === version) fill(content, h("p", { class: "error-text" }, `概览读取失败：${(error as Error).message}`));
      } finally {
        refreshing = false;
      }
    };
    const rangeButtons: HTMLButtonElement[] = [];
    const ranges = h("div", { class: "overview-ranges", role: "group", "aria-label": "请求统计时间范围" },
      ([ ["today", "当天"], ["7d", "7天"], ["30d", "30天"] ] as const).map(([value, label]) => {
        const button = h("button", { type: "button", class: `overview-range${overviewRange === value ? " active" : ""}`, "aria-pressed": String(overviewRange === value), onclick: () => {
          if (overviewRange === value) return;
          overviewRange = value;
          for (let index = 0; index < rangeButtons.length; index++) {
            const active = ["today", "7d", "30d"][index] === value;
            rangeButtons[index].className = "overview-range" + (active ? " active" : "");
            rangeButtons[index].setAttribute("aria-pressed", String(active));
          }
          void refresh();
        } }, label);
        rangeButtons.push(button);
        return button;
      }));
    fill(main, h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "概览"), h("p", { class: "intro" }, "按账号查看请求数、余额与签到状态。请求统计按30分钟聚合并保存在本机 SQLite。")), ranges), content, detailDialog);
    void refresh();
    overviewTimer = setInterval(() => { void refresh(); }, 30_000);
  }
  function renderFailures() {
    const filter = { provider: "", account: "", search: "" };
    let records: PageObject[] = [];
    const providerSelect = h("select", { "aria-label": "按供应商筛选失败记录", onchange: (event: Event) => { filter.provider = (event.target as HTMLSelectElement).value; filter.account = ""; renderControls(); renderList(); } });
    const accountSelect = h("select", { "aria-label": "按账号筛选失败记录", onchange: (event: Event) => { filter.account = (event.target as HTMLSelectElement).value; renderList(); } });
    const searchInput = h("input", { type: "search", placeholder: "搜索 URL、错误或请求体", "aria-label": "搜索失败记录", oninput: (event: Event) => { filter.search = (event.target as HTMLInputElement).value; renderList(); } });
    const countLabel = h("span", { class: "hint" });
    const list = h("div", { class: "failures-content", role: "status", "aria-live": "polite" });
    const renderControls = () => {
      const providers = [...new Set(records.map((row) => String(row.providerId ?? "")).filter(Boolean))].sort();
      const accounts = [...new Set(records.filter((row) => !filter.provider || row.providerId === filter.provider).map((row) => String(row.accountId ?? "")).filter(Boolean))].sort();
      fill(providerSelect, h("option", { value: "" }, "全部供应商"), ...providers.map((id) => h("option", { value: id }, id)));
      providerSelect.value = providers.includes(filter.provider) ? filter.provider : "";
      fill(accountSelect, h("option", { value: "" }, "全部账号"), ...accounts.map((id) => h("option", { value: id }, id)));
      accountSelect.value = accounts.includes(filter.account) ? filter.account : "";
      if (!searchInput.value) searchInput.value = filter.search;
    };
    const pre = (value: unknown) => {
      if (value === null || value === undefined || value === "") return h("span", { class: "hint" }, "（无）");
      return h("pre", { class: "failure-json mono" }, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    };
    const renderList = () => {
      const query = filter.search.trim().toLowerCase();
      const rows = records.filter((row) => {
        if (filter.provider && row.providerId !== filter.provider) return false;
        if (filter.account && row.accountId !== filter.account) return false;
        if (query && !JSON.stringify(row).toLowerCase().includes(query)) return false;
        return true;
      });
      countLabel.textContent = `当日失败 ${rows.length} / ${records.length} 条`;
      const cards = rows.map((row) => {
        const at = typeof row.at === "number" ? new Date(row.at) : null;
        const status = typeof row.status === "number" ? `HTTP ${row.status}` : "无 HTTP 状态";
        const contentType = typeof row.contentType === "string" && row.contentType ? row.contentType : "无 Content-Type";
        const message = typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : "";
        return h("article", { class: "failure-card" },
          h("div", { class: "failure-card-head" },
            h("div", {}, h("h3", {}, `${row.providerId ?? ""} · ${row.accountId ?? ""}`), h("p", { class: "hint" }, `${at ? at.toLocaleString("zh-CN", { hour12: false }) : ""} · ${row.method ?? ""} ${row.url ?? ""}`)),
            h("span", { class: "failure-code" }, `${row.error ?? "failed"} · ${status}`)),
          h("p", { class: "failure-message" }, message || "无上游错误消息"),
          h("p", { class: "hint" }, `Content-Type: ${contentType}`),
          h("details", {}, h("summary", {}, "查看原始请求与响应", h("span", { class: "hint" }, "（仅当前日期保留）")),
            h("div", { class: "failure-details" },
              h("div", { class: "failure-detail-grid" },
                h("section", {}, h("h4", {}, "请求头"), pre(row.requestHeaders)),
                h("section", {}, h("h4", {}, "响应头"), pre(row.responseHeaders))),
              h("section", {}, h("h4", {}, "请求体"), pre(row.requestBody)),
              h("section", {}, h("h4", {}, "上游原始响应"), pre(row.responseBody)))));
      });
      fill(list, cards.length ? h("div", { class: "failure-list" }, cards) : h("div", { class: "card overview-empty" }, h("h3", {}, records.length ? "没有符合筛选的失败记录" : "今日暂无失败记录"), h("p", { class: "hint" }, "失败请求的请求信息与上游原始响应按本地日期保留一天；凭据与认证头会脱敏。")));
    };
    const filters = h("div", { class: "failure-filters" }, providerSelect, accountSelect, searchInput, countLabel);
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "失败记录"), h("p", { class: "intro" }, "保留当天的失败请求、网络/HTTP/流中错误和上游原始响应内容，便于定位上游故障；凭据、令牌和认证信息已脱敏。"))),
      filters, list);
    void (async () => {
      try {
        const response = await pageFetch("api/failures", {});
        const reply = await response.json();
        if (!response.ok || !isObj(reply) || !Array.isArray(reply.failures)) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : "失败记录读取失败");
        records = reply.failures.filter((row: unknown) => isObj(row));
        renderControls(); renderList();
      } catch (error) {
        fill(list, h("p", { class: "error-text" }, `失败记录读取失败：${(error as Error).message}`));
      }
    })();
  }
  const renderMain = () => {
    clearInterval(overviewTimer);
    overviewTimer = undefined;
    shell.renderVersion++;
    for (const row of shell.telegramRows) row.stop();
    shell.telegramRows.length = 0;
    shell.refreshGlobalCredentials = undefined;
    shell.checkinRows.clear();
    shell.ensureSelection();
    const top = main.scrollTop, y = window.scrollY;
    if (shell.state.sel.kind === "json") api.json!.renderJson();
    else if (shell.state.sel.kind === "overview") renderOverview();
    else if (shell.state.sel.kind === "failures") renderFailures();
    else if (shell.state.sel.kind === "routes") routes.renderRoutes();
    else if (shell.state.sel.kind === "telegram") renderTelegram();
    else form.renderForm(shell.state.sel);
    main.scrollTop = top;
    if (y) window.scrollTo(0, y);
  };
  shell = globalThis.AutocompactShell({
    L, elements, pageToken: () => pageToken, reopenPage,
    applyJson: () => api.json!.applyJson(),
    refreshDiscovered: () => { void refreshDiscovered(); },
    renderMain,
  });

  const accounts = globalThis.AutocompactAccounts({
    L, state: shell.state, h, fill, field: (ctx, def, control) => basics.field(ctx, def, control),
    touch: () => shell.touch(), renderMain, showStatus: shell.showStatus,
    secretInput: (label, value, write, options) => basics.secretInput(label, value, write, options),
    checkinRows: shell.checkinRows, checkinFlights: shell.checkinFlights, checkinResults: shell.checkinResults,
    pageToken: () => pageToken, pageFetch, uniqueName: shell.uniqueName,
    revision: () => shell.revision, saving: () => shell.saving, dirtyNow: () => shell.dirtyNow(), renderVersion: () => shell.renderVersion,
  });
  const basics = globalThis.AutocompactBasics({
    L, state: shell.state, h, fill, touch: () => shell.touch(), renderMain,
    getSlots,
    balanceChoice: accounts.balanceChoice, BALANCE_SPECS: accounts.BALANCE_SPECS,
  });
  const telegram = globalThis.AutocompactTelegram({
    L, state: shell.state, h,
    field: (ctx, def, control) => basics.field(ctx, def, control),
    secretInput: (label, value, write, options) => basics.secretInput(label, value, write, options),
    numberOf: basics.numberOf, touch: () => shell.touch(), renderMain,
    pageToken: () => pageToken, pageFetch, telegramRows: shell.telegramRows,
    refreshCredential: () => shell.refreshGlobalCredentials?.(),
    reopenPage, armed: shell.armed,
  });
  const jsonApi = globalThis.AutocompactJson({
    L, state: shell.state, h, fill, main, notices,
    collapsibleCard: shell.collapsibleCard, touch: () => shell.touch(), showStatus: shell.showStatus, setSlots,
  });
  api.json = jsonApi;
  const models = globalThis.AutocompactModelEditor({
    L, state: shell.state, stash: shell.stash, clone, h, fill, touch: () => shell.touch(), uniqueName: shell.uniqueName,
    listEditor: basics.listEditor, field: basics.field, valueEditor: accounts.valueEditor, kvList: basics.kvList,
    mergedFor: L.mergedFor, isObj: L.isObj, asList: L.asList, getPath: L.getPath, setPath: L.setPath,
    textOf: basics.textOf, numberOf: basics.numberOf, renameKey: L.renameKey, showStatus: shell.showStatus,
  });
  const form = globalThis.AutocompactForm({
    L, state: shell.state, h, fill, main, notices,
    collapsibleCard: shell.collapsibleCard, modelsField: models.modelsField,
    layerOf: shell.layerOf, errorsFor: shell.errorsFor, scopeOf: shell.scopeOf,
    renameEntry: shell.renameEntry, duplicateProvider: shell.duplicateProvider, removeEntry: shell.removeEntry, armed: shell.armed,
    setSlots, getPath: L.getPath, setPath: L.setPath, mergedFor: L.mergedFor,
    urlOrKeyField: basics.urlOrKeyField, keyConfigField, headersField, promptField, templatesField, checkinField, telegramAccountsField: telegram.telegramAccountsField, simple: basics.simple,
  });
  const routes = globalThis.AutocompactRoutes({
    L, state: shell.state, h, fill, main, notices, window,
    collapsibleCard: shell.collapsibleCard, setSlots,
    discoveredCatalog: () => shell.discoveredCatalog,
    textOf: basics.textOf, touch: () => shell.touch(), showStatus: shell.showStatus, renderMain,
  });
  const saveApi = globalThis.AutocompactSave({
    L, state: shell.state, showStatus: shell.showStatus, touch: () => shell.touch(), renderMain,
    pruned: shell.pruned, ensureSelection: shell.ensureSelection,
    applyJson: () => jsonApi.applyJson(), select: shell.select, scopeOf: shell.scopeOf, configRequest,
    revision: () => shell.revision, setRevision: (value) => { shell.revision = value; },
    saving: () => shell.saving, setSaving: (value) => { shell.saving = value; },
    pendingSync: () => shell.pendingSync, setPendingSync: (value) => { shell.pendingSync = value; },
    portWarning: () => shell.portWarning, statusText: () => status.textContent ?? "", statusClass: () => status.className, saveButton,
    dirtyNow: () => shell.dirtyNow(), pageFetch, waitForService,
  });

  // ---------- 账号凭据字段（cred / balance_key）与 key / headers / prompt / checkin / templates 字段 ----------
  const presetTitle = (preset: PagePreset) => `${preset.name}（${preset.description}）`;
  const mergedCheckin = (ctx: PageContext) => L.mergeConfig({ checkin: clone(ctx.inherited.checkin) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
  const customOrLegacy = (value: PageObject) => value?.type === "code" || value?.type === "upload" || value?.type === "module";
  const credSummary = (spec: CredentialSpec) => spec.mode === "none" ? "未启用，无需填写 cred。"
    : `${spec.title}，${spec.mode === "login" ? "cred 填写登录账号和口令。" : spec.mode === "token" ? `cred 填写${spec.label}。`
      : spec.hint ? "账号或池外层的 cred 可填 Telegram 账号 ID，也可按脚本需要填写凭据。" : "请先选择有效预设。"}`;
  const bindingHead = (title: string, tag: string, required = false) => h("div", { class: "binding-head" }, h("span", { class: "inline-title" }, title), h("span", { class: `tag${required ? " req" : ""}` }, tag));

  function keyConfigField(ctx: PageContext, def: PageField) {
    const bindingValue = (entry: string | PageObject, key: "cred" | "balance_key") => typeof entry === "string" ? undefined : entry?.[key];
    const read = () => ctx.layer.key ?? ctx.layer.apiKey;
    const inherited = ctx.inherited.key ?? ctx.inherited.apiKey;
    const write = (value: unknown) => { ctx.set(["key"], value); ctx.set(["apiKey"], undefined); };
    const entries = () => L.asList<string | PageObject>(read());
    const wrap = h("div", { class: "stack" });
    const actionButtons = new Set<HTMLButtonElement>();
    const effective = ctx.kind === "provider" ? L.mergedFor(shell.state.options, ctx.layer) : undefined;
    const update = (index: number, value: string | PageObject) => {
      const next = entries().slice(); next[index] = value;
      write(Array.isArray(read()) || next.length !== 1 ? next : next[0]);
    };
    const style = accounts.balanceChoice(ctx.layer.balance ?? ctx.inherited.balance) ?? "openai";
    const checkin = mergedCheckin(ctx);
    const preset = checkin?.type === "preset" ? L.PRESETS.get(checkin.preset) : undefined;
    const poolOnly = preset?.credential.scope === "account";
    const spec = accounts.credSpec(checkin, preset);
    const custom = customOrLegacy(checkin);
    const registry = shell.state.options.global?.telegramAccounts;
    const memberSpec = custom ? { ...spec, hint: "池成员的 cred 单独保留，自定义签到使用池外层的 cred。" } : spec;
    const summary = h("div", { class: "binding-summary" },
      h("p", { class: "hint" }, h("strong", {}, "签到："), credSummary(spec)),
      h("p", { class: "hint" }, h("strong", {}, "余额："), `${accounts.BALANCE_SPECS[style].name}，${accounts.BALANCE_SPECS[style].summary}`));
    const render = () => {
      const telegramIds: string[] | undefined = (custom || preset?.telegram) && registry && !globalThis.AutocompactTelegramConfig.problem(registry) ? registry.accounts : undefined;
      for (const button of actionButtons) shell.checkinRows.delete(button);
      actionButtons.clear();
      fill(wrap, summary, read() === undefined ? h("p", { class: "hint" }, inherited === undefined ? "尚未配置 API key。" : "正在继承 API key；添加或编辑前可复制继承配置。") : null,
        read() === undefined && ctx.kind === "provider" ? L.asList<string | PageObject>(inherited).map((entry, index) => h("div", { class: "model account" },
          h("strong", {}, `${isObj(entry) ? entry.name ?? entry.id ?? `账号 ${index + 1}` : `账号 ${index + 1}`}${isObj(entry) && Object.hasOwn(entry, "keys") ? " · 密钥池" : ""}（继承）`),
          h("p", { class: "hint" }, "只读继承账号；复制继承配置后可编辑。"), accounts.checkinAction(ctx, effective, index, actionButtons))) : null,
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
          const metadata = (key: "id" | "name", text: string) => h("label", { class: "inline" }, text, h("input", { type: "text", value: typeof entry === "string" ? "" : entry?.[key] ?? "", "aria-label": `${label} ${key}`, spellcheck: "false", oninput(e) { set(key, basics.textOf(e.target)); shell.touch(); } }));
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
            return h("div", { class: "key-pool" }, basics.secretInput(keyLabel, isObj(binding) ? binding.key : binding, (value) => {
              if (isObj(current())) put("key", value);
              else set("keys", poolKeys().map((item, i) => i === keyIndex ? value : item));
            }), !poolOnly && accounts.credentialBinding(() => bindingValue(current(), "cred"), (value) => put("cred", value), `${keyLabel} cred`, memberSpec),
            accounts.balanceBinding(() => bindingValue(current(), "balance_key"), (value) => put("balance_key", value), `${keyLabel} balance_key`, style),
            h("button", { type: "button", class: "link", onclick() { set("keys", poolKeys().filter((_, i) => i !== keyIndex)); renderKeys(); shell.touch(); } }, `移除 ${keyLabel}`));
          }), h("button", { type: "button", class: "ghost", onclick() { set("keys", [...poolKeys(), ""]); renderKeys(); shell.touch(); } }, `添加 ${label} 池密钥`));
          if (pool) renderKeys();
          return h("div", { class: "model account" }, h("div", { class: "row" }, h("strong", { class: "grow" }, pool ? `${label} · 密钥池` : label),
            h("button", { type: "button", class: "icon", "aria-label": `移除 ${label}`, onclick() { const next = entries().filter((_, i) => i !== index); write(next.length ? next : undefined); render(); shell.touch(); } }, "✕")),
            h("div", { class: "model-grid" }, metadata("id", "账号 ID（可选）"), metadata("name", "显示名称（可选）")),
            pool ? keys : basics.secretInput(`${label} API key`, isObj(entry) ? entry.key : entry, (value) => { if (isObj(get())) set("key", value); else update(index, value); }),
            preset?.telegram ? h("label", { class: "inline" }, "Telegram 账号", h("select", { "aria-label": `${label} Telegram 账号`,
              onchange(e) { set("telegramAccount", e.target.value || undefined); shell.touch(); } },
              h("option", { value: "", selected: !telegramAccount }, telegramIds?.length ? "请选择账号" : "请先配置全局 Telegram Accounts"),
              telegramAccount && !telegramIds?.includes(telegramAccount) ? h("option", { value: telegramAccount, selected: true }, `${telegramAccount}（未配置）`) : null,
              telegramIds?.map(id => h("option", { value: id, selected: id === telegramAccount }, id)))) : null,
            accounts.credentialBinding(() => bindingValue(get(), "cred"), (value) => set("cred", value), `${label} cred`, spec, custom ? telegramIds : undefined),
            pool ? null : accounts.balanceBinding(() => bindingValue(get(), "balance_key"), (value) => set("balance_key", value), `${label} balance_key`, style), accounts.checkinAction(ctx, effective, index, actionButtons));
        }), h("div", { class: "model-toolbar" },
          inherited !== undefined && read() === undefined ? h("button", { type: "button", class: "secondary small", onclick() { write(clone(inherited)); render(); shell.touch(); } }, "复制继承的账号配置") : null,
          h("button", { type: "button", class: "ghost", onclick() { write([...entries(), ""]); render(); shell.touch(); } }, "添加 API key 账号"),
          h("button", { type: "button", class: "ghost", onclick() { write([...entries(), { keys: [""] }]); render(); shell.touch(); } }, "添加账号池")));
    };
    if (ctx.kind === "global" && (custom || preset?.telegram)) shell.refreshGlobalCredentials = render;
    render();
    return basics.field({ ...ctx, set: (_, value) => write(value) }, { ...def, own: read() !== undefined }, wrap);
  }

  function headersField(ctx: PageContext, def: PageField) {
    const read = () => (isObj(L.getPath(ctx.layer, def.path)) ? Object.entries(L.getPath(ctx.layer, def.path)) : []);
    const write = (entries: PagePair[]) => ctx.set(def.path, entries.length ? Object.fromEntries(entries) : undefined);
    return basics.field(ctx, def, basics.kvList(read, write, "添加请求头"));
  }

  function promptField(ctx: PageContext, def: PageField) {
    const value = L.getPath(ctx.layer, def.path);
    const mode = value === undefined ? "" : value === false ? "off" : value === true ? "builtin" : "custom";
    const inheritedValue = L.getPath(ctx.inherited, def.path);
    const inherited = inheritedValue === undefined ? false : inheritedValue;
    const effective = value === undefined ? inherited : value;
    const inheritedMode = effective === false ? "关闭" : effective === true ? "内置提示词" : "自定义提示词";
    const area = h("textarea", { rows: 4, spellcheck: "false", value: typeof effective === "string" ? effective : "", placeholder: "自定义提示词；{n} 会替换为 maxMessages",
      oninput: (e) => { ctx.set(def.path, e.target.value === "" ? "" : e.target.value); shell.touch(); } });
    area.hidden = effective !== "custom" && typeof effective !== "string";
    const select = h("select", { onchange(e) {
      const v = e.target.value;
      ctx.set(def.path, v === "" ? undefined : v === "off" ? false : v === "builtin" ? true : (area.value || "当前自动压缩窗口为 {n} 条消息，工具调用和结果也计数。超过窗口后历史会自动压缩，请减少工具调用轮次，尽量批量调用工具。"));
      if (v === "custom" && !area.value) area.value = L.getPath(ctx.layer, def.path);
      area.hidden = v !== "custom"; shell.touch();
    } },
      h("option", { value: "", selected: mode === "" }, ctx.kind !== "global" ? `继承（${inheritedMode}）` : "默认（关闭）"),
      h("option", { value: "off", selected: mode === "off" }, "关闭"),
      h("option", { value: "builtin", selected: mode === "builtin" }, "使用内置提示词"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"));
    return basics.field(ctx, def, h("div", { class: "stack" }, select, area));
  }

  function checkinField(ctx: PageContext, def: PageField) {
    const set = ctx.set;
    ctx = { ...ctx, set(path, value) {
      if (path.length === 1 && path[0] === "checkin" && value === undefined) {
        const bucket = { ...shell.stash.get(ctx.layer) };
        delete bucket.checkin; delete bucket.checkinCustomType;
        shell.stash.set(ctx.layer, bucket);
      }
      set(path, value);
    } };
    const own = ctx.layer.checkin, inherited = ctx.inherited.checkin;
    const effective = L.mergeConfig({ checkin: clone(inherited) }, own === undefined ? {} : { checkin: own }).checkin;
    const mode = own === undefined ? "" : own === false ? "disabled" : customOrLegacy(effective) ? "custom" : isObj(effective) ? effective.type : "invalid";
    const label = (value: PageObject | false | undefined) => value === undefined || value === false ? "关闭" : value?.type === "preset" ? "预设" : customOrLegacy(value) ? "自定义" : "无效配置";
    const switchMode = (next: string) => {
      const bucket = { ...shell.stash.get(ctx.layer) };
      if (next === "custom" && bucket.checkinCustomType === "module") bucket.checkinCustomType = "code";
      const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
      if (isObj(current)) bucket.checkin = clone(current);
      if (customOrLegacy(current)) bucket.checkinCustomType = current.type;
      shell.stash.set(ctx.layer, bucket);
      const previous = isObj(current) ? current : bucket.checkin ?? inherited;
      ctx.set(["checkin"], L.checkinForMode(previous, next === "custom" ? (bucket.checkinCustomType === "module" ? "code" : bucket.checkinCustomType ?? "custom") : next));
      renderMain(); shell.touch();
    };
    const picker = h("select", { "aria-label": "签到方式", onchange: (e) => switchMode(e.target.value) },
      h("option", { value: "", selected: mode === "" }, ctx.kind !== "global" ? `继承（${label(inherited)}）` : `默认（${label(inherited)}）`),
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
    const version = shell.renderVersion;
    const source = custom && !legacy ? jsonApi.javascriptEditor(effective.source ?? "", sourceDef.label,
      code ? "const response = await ctx.fetch(\"checkin\", { method: \"POST\", headers: ctx.headers });\nreturn { outcome: response.ok ? \"done\" : \"failed\" };" : "export default async function(ctx) {\n  return { outcome: \"done\" };\n}",
      (value) => { uploadRequest++; ctx.set(["checkin", "source"], value); shell.touch(); }) : null;
    const fileInput = custom ? h("input", { type: "file", accept: ".js,.mjs,text/javascript,application/javascript", "aria-label": "上传签到文件",
      async onchange(e) {
        const file = e.target.files?.[0];
        const request = ++uploadRequest;
        if (!file) return;
        try {
          if (!/\.(?:m?js)$/i.test(file.name)) throw new Error("请选择 .js 或 .mjs 文件");
          const text = (await file.text()).replace(/^﻿/, "");
          if (version !== shell.renderVersion || request !== uploadRequest) return;
          if (!text.trim()) throw new Error("文件内容为空，请选择包含签到模块代码的文件");
          const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
          ctx.set(["checkin"], { ...L.checkinForMode(current, "upload"), source: text });
          renderMain(); shell.touch(); shell.showStatus("已载入文件，请检查代码后保存配置。");
        } catch (error) {
          if (version === shell.renderVersion && request === uploadRequest) {
            const { message } = error as Error;
            shell.showStatus(message === "请选择 .js 或 .mjs 文件" || message?.startsWith("文件内容为空") ? message : "读取文件失败，请重新选择文件。", "error");
          }
        } finally { e.target.value = ""; }
      } }) : null;
    return h("div", { class: "field wide stack" },
      basics.field(ctx, def, picker),
      preset ? basics.field(ctx, { path: ["checkin", "preset"], label: "签到预设", wide: true, hint: selectedPreset?.ui.hint },
        h("select", { "aria-label": "签到预设", onchange(e) { ctx.set(["checkin", "preset"], e.target.value); renderMain(); shell.touch(); } },
          Array.from(L.PRESETS.values(), (entry) => h("option", { value: entry.id, selected: entry === selectedPreset }, presetTitle(entry))),
          !selectedPreset ? h("option", { value: effective.preset ?? "", selected: true }, "请选择有效预设") : null)) : null,
      custom ? basics.field(ctx, { path: ["checkin", "type"], label: "自定义方式", wide: true, hint: "函数体与模块共用 source，切换后请按对应格式检查代码。" },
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
      active && !preset ? basics.field(ctx, { path: ["checkin", "refreshToken"], label: "刷新令牌（refreshToken）", wide: true,
        hint: "可选；脚本通过 ctx.refreshToken 读取（未配置时为空字符串），自定义签到不会自动刷新令牌。清空输入会显式覆盖继承，重置恢复继承。" },
        h("input", { type: "password", "aria-label": "刷新令牌（refreshToken）", autocomplete: "off", spellcheck: "false", value: effective.refreshToken ?? "",
          placeholder: "可选网页刷新令牌", oninput(e) { ctx.set(["checkin", "refreshToken"], e.target.value); shell.touch(); } })) : null,
      custom && !legacy ? basics.field(ctx, sourceDef, source) : null,
      active ? basics.simple(ctx, { type: "int", path: ["checkin", "timeoutMs"], label: "签到超时（ms）", min: 100, def: 15000, hint: "至少 100 的整数，默认 15000；0 不允许。留空继承或使用默认值。" }) : null,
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
    const names = () => Object.keys(isObj(shell.state.options.templates) ? shell.state.options.templates : {});
    const read = () => L.asList(ctx.layer.templates).map(String);
    const write = (items: string[]) => ctx.set(["templates"], items.length ? items : undefined);
    const render = () => {
      const chosen = read(), free = names().filter((n) => !chosen.includes(n));
      fill(wrap,
        ...chosen.map((name, i) => h("div", { class: "row chip" }, h("span", { class: "grow" }, `${i + 1}. ${name}`),
          h("button", { type: "button", class: "icon", title: "上移", disabled: i === 0, onclick() { const n = read(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); renderMain(); shell.touch(); } }, "↑"),
          h("button", { type: "button", class: "icon", title: "下移", disabled: i === chosen.length - 1, onclick() { const n = read(); [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); renderMain(); shell.touch(); } }, "↓"),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const n = read(); n.splice(i, 1); write(n); renderMain(); shell.touch(); } }, "✕"))),
        free.length ? h("select", { onchange(e) { if (!e.target.value) return; write([...read(), e.target.value]); renderMain(); shell.touch(); } },
          h("option", { value: "" }, chosen.length ? "追加模板…" : "选择模板…"), free.map((n) => h("option", { value: n }, n))) : null,
        !chosen.length && !free.length ? h("p", { class: "hint" }, "暂无模板，可在侧边栏新建。") : null);
    };
    render();
    return basics.field(ctx, def, wrap);
  }

  function renderTelegram() {
    const layer: PageObject = shell.state.options.global ??= {};
    const ctx: PageContext = { kind: "global", layer, set: (path, value) => L.setPath(layer, path, value), inherited: {} };
    setSlots(new Map());
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "Telegram Accounts"), h("p", { class: "intro" }, "供支持 Telegram 的预设和自定义签到使用的个人账号。所有账号共用一套应用凭据，登录会话只保存在服务本机。"))),
      notices,
      shell.collapsibleCard("telegram:credentials", "应用凭据与账号", "从 my.telegram.org 获取应用凭据。代理使用服务进程的 ALL_PROXY、HTTPS_PROXY 或 HTTP_PROXY 设置（按此顺序）；修改后需重启服务。",
        telegram.telegramAccountsField(ctx, { path: ["telegramAccounts"], label: "应用凭据与账号" }), { open: true }));
  }

  // ---------- 事件绑定与初始化 ----------
  saveButton.addEventListener("click", () => saveApi.save());
  revertButton.addEventListener("click", () => saveApi.revert());
  migrateButton.addEventListener("click", () => saveApi.migrateAndSave());
  restartButton.addEventListener("click", () => saveApi.restartService());
  addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (!saveButton.disabled) saveApi.save(); } });
  addEventListener("beforeunload", (e) => { if (shell.dirtyNow()) { e.preventDefault(); e.returnValue = ""; } });
  addEventListener("magpie-hide", () => { for (const row of shell.telegramRows) row.pause(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) for (const row of shell.telegramRows) row.pause(); });
  addEventListener("pagehide", () => { for (const row of shell.telegramRows) row.stop(); });
  addEventListener("pageshow", (e) => { if (e.persisted) { renderMain(); shell.touch(); } });

  try {
    const loaded = await configRequest("get", {});
    shell.state.options = clone(loaded.options);
    shell.revision = loaded.revision;
    shell.state.saved = JSON.stringify(shell.pruned(shell.state.options));
  } catch (error) {
    shell.showStatus(`读取配置失败：${(error as Error).message ?? error}`, "error");
    saveButton.disabled = true;
    return;
  }
  async function refreshDiscovered() {
    if (!pageToken) await refreshPageToken();
    if (!pageToken) return;
    try {
      const response = await pageFetch("api/takeover/catalog", {});
      if (!response.ok) return;
      const reply = await response.json();
      if (!isObj(reply) || !isObj(reply.models)) return;
      const next: typeof shell.discoveredCatalog = {};
      for (const [alias, info] of Object.entries(reply.models)) {
        if (!isObj(info) || !Array.isArray(info.providers) || !Array.isArray(info.protocols)) continue;
        next[alias] = { providers: info.providers.filter((id: unknown): id is string => typeof id === "string"),
          protocols: info.protocols.filter((protocol: unknown): protocol is string => typeof protocol === "string") };
      }
      if (JSON.stringify(next) !== JSON.stringify(shell.discoveredCatalog)) {
        shell.discoveredCatalog = next;
        if (shell.state.sel.kind === "routes") { renderMain(); shell.touch(); }
      }
    } catch { /* 页面仍可使用静态模型声明编辑覆盖。 */ }
  }
  shell.state.sel = { kind: "overview" };
  renderMain();
  shell.touch();
})().catch((error) => {
  const status = document.getElementById("status");
  if (status) {
    status.textContent = `页面初始化失败：${(error as Error).message ?? error}`;
    status.className = "error";
  }
});
