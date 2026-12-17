// 保存、还原、旧签到凭据迁移、服务重启与宿主同步；保存后由服务即时应用。
globalThis.AutocompactSave = function (deps: PageSaveDeps): PageSave {
  const { L, state, showStatus, touch, renderMain, pruned, ensureSelection, applyJson, select, scopeOf, configRequest, revision, setRevision, saving, setSaving, pendingSync, setPendingSync, dirtyNow, pageFetch, waitForService } = deps;
  const { isObj, clone } = L;
  async function syncHost() {
    showStatus("服务已即时应用，正在同步当前 Magpie…");
    try {
      const reloaded = await globalThis.AutocompactHost.reload();
      setPendingSync(false);
      showStatus(reloaded ? "服务已即时应用，当前 Magpie 已同步。" : "服务已保存；请手动重新加载 Magpie。", "ok");
    } catch (error) {
      setPendingSync(true);
      showStatus(`服务已保存并即时应用；宿主同步失败：${(error as Error).message ?? error}。请重试宿主同步。`, "error");
    }
  }
  async function save() {
    if (!revision() || saving()) return;
    if (pendingSync()) {
      setSaving(true);
      touch();
      try { await syncHost(); } finally { setSaving(false); touch(); }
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
    setSaving(true);
    touch();
    showStatus("正在保存…");
    try {
      const saved = await configRequest("set", { options: payload, revision: revision() });
      setRevision(saved.revision);
      state.saved = JSON.stringify(pruned(saved.options));
      const edited = JSON.stringify(state.options) !== draft || (state.sel.kind === "json" && state.jsonText !== jsonDraft);
      if (!edited) {
        state.options = clone(saved.options);
        ensureSelection();
        if (state.sel.kind === "json") state.jsonText = JSON.stringify(pruned(state.options), null, 2);
        renderMain();
      }
      if (saved.registrationChanged) {
        setPendingSync(true);
        touch();
        await syncHost();
      } else showStatus("服务已保存并即时应用。", "ok");
      if (edited || importedPort) showStatus(`${deps.statusText()}${edited ? "当前新草稿尚未保存。" : ""}${importedPort ? deps.portWarning() : ""}`, deps.statusClass());
    } catch (error) {
      showStatus(`保存失败：${(error as Error).message ?? error}`, "error");
    } finally {
      setSaving(false);
      touch();
    }
  }
  async function migrateAndSave() {
    if (!revision() || saving()) return;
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
    showStatus(pendingSync() ? "服务已保存，仍需重试宿主同步。" : "", pendingSync() ? "error" : "");
    renderMain(); touch();
  }

  async function restartService() {
    if (!revision() || saving()) return;
    setSaving(true);
    touch();
    showStatus("正在重启服务…");
    try {
      const response = await pageFetch("api/service/restart", {});
      if (!response.ok) {
        let message: unknown;
        try { message = (await response.json())?.error; } catch { message = undefined; }
        throw new Error(typeof message === "string" && message ? message : `服务重启失败（HTTP ${response.status}）`);
      }
      await response.body?.cancel();
      if (!(await waitForService())) throw new Error("服务重启超时，请稍后刷新页面");
      const clean = !dirtyNow();
      const loaded = await configRequest("get", {});
      setRevision(loaded.revision);
      state.saved = JSON.stringify(pruned(loaded.options));
      if (clean) {
        state.options = clone(loaded.options);
        ensureSelection();
        if (state.sel.kind === "json") state.jsonText = JSON.stringify(pruned(state.options), null, 2);
        renderMain();
      }
      showStatus("服务已重启。", "ok");
    } catch (error) {
      showStatus(`重启服务失败：${(error as Error).message ?? error}`, "error");
    } finally {
      setSaving(false);
      touch();
    }
  }

  return { syncHost, save, migrateAndSave, revert, restartService };
};
