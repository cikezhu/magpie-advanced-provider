// 配置页外壳：顶栏、侧边栏与主视图切换。页面状态与保存/校验/重启等在 runtime.ts；
// 各视图（概览、失败记录、表单等）是独立组件，按选中项渲染。
import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from "vue";
import { h } from "./vnode.ts";
import {
  chrome, state, hooks, select, touch, dirtyNow, scopeOf, refreshMain, save, revert, migrateAndSave, restartService,
  initialize, addTemplate, addProvider, duplicateProvider, removeEntry, renameEntry, sidebarTemplates, sidebarProviders, navCount,
  type Selection,
} from "./runtime.ts";
import Overview from "./overview.ts";
import Failures from "./failures.ts";
import Routes from "./routes.ts";
import Telegram from "./telegram.ts";
import JsonSource from "./json.ts";
import FormView from "./form.ts";

export default defineComponent({
  name: "EditorShell",
  setup() {
    const ready = ref(false);
    const initError = ref("");
    const jsonApi = ref<{ apply(): boolean } | null>(null);
    hooks.applyJson = () => jsonApi.value?.apply() ?? true;

    onMounted(async () => {
      const loaded = await initialize();
      if (!loaded) { initError.value = chrome.statusText; ready.value = true; return; }
      state.sel = { kind: "overview" };
      refreshMain();
      ready.value = true;
      addEventListener("keydown", onKeydown);
      addEventListener("beforeunload", onBeforeUnload);
      addEventListener("magpie-hide", onMagpieHide);
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("pagehide", onPageHide);
      addEventListener("pageshow", onPageShow);
    });

    const saveDisabled = computed(() => !chrome.revision || chrome.saving || (!dirtyNow() && !chrome.pendingSync));
    const revertDisabled = computed(() => !chrome.revision || !dirtyNow());
    const migrateHidden = computed(() => !globalThis.AutocompactLogic.hasLegacyCheckinCredentials(state.options));
    const migrateDisabled = computed(() => !chrome.revision || chrome.saving || migrateHidden.value);
    const restartDisabled = computed(() => !chrome.revision || chrome.saving);
    const saveLabel = computed(() => (chrome.pendingSync ? "重试宿主同步" : "保存"));
    const templateNames = computed(() => sidebarTemplates());
    const providers = computed(() => sidebarProviders());
    const selected = (sel: Selection) => state.sel.kind === sel.kind && ("name" in state.sel ? state.sel.name : undefined) === ("name" in sel ? sel.name : undefined);

    function onKeydown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        if (!saveDisabled.value) void save();
      }
    }
    function onBeforeUnload(event: BeforeUnloadEvent) {
      if (dirtyNow()) { event.preventDefault(); event.returnValue = ""; }
    }
    function onMagpieHide() { globalThis.AutocompactEditor?.pauseTelegram?.(); }
    function onVisibility() { if (document.hidden) globalThis.AutocompactEditor?.pauseTelegram?.(); }
    function onPageHide() { globalThis.AutocompactEditor?.stopTelegram?.(); }
    function onPageShow(event: PageTransitionEvent) { if (event.persisted) refreshMain(); }
    onBeforeUnmount(() => {
      removeEventListener("keydown", onKeydown);
      removeEventListener("beforeunload", onBeforeUnload);
      removeEventListener("magpie-hide", onMagpieHide);
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("pagehide", onPageHide);
      removeEventListener("pageshow", onPageShow);
    });

    return () => {
      const topbar = h("header", { class: "topbar" },
        h("div", { class: "brand" }, h("h1", {}, "高级供应商")),
        h("div", { class: "top-actions" },
          h("output", { id: "status", role: "status", "aria-live": "polite", class: chrome.statusClass }, chrome.statusText),
          h("button", { id: "restart", type: "button", class: "secondary", disabled: restartDisabled.value, onClick: () => void restartService() }, "重启服务"),
          h("button", { id: "migrate", type: "button", class: "secondary", hidden: migrateHidden.value, disabled: migrateDisabled.value, onClick: () => void migrateAndSave() }, "迁移签到并保存"),
          h("button", { id: "revert", type: "button", class: "secondary", disabled: revertDisabled.value, onClick: () => revert() }, "还原"),
          h("button", { id: "save", type: "button", disabled: saveDisabled.value, onClick: () => void save() }, saveLabel.value)));
      if (!ready.value) {
        return [topbar, h("main", { class: "content" }, initError.value ? h("p", { class: "error-text" }, initError.value) : null)];
      }
      const navItem = (sel: Selection, label: string, extra: { dot?: boolean; off?: boolean; tag?: string; scope?: string } = {}) => {
        const count = navCount(sel, extra.scope as never);
        return h("button", { type: "button", class: `nav-item${selected(sel) ? " active" : ""}${extra.off ? " off" : ""}`, onClick: () => select(sel) },
          extra.dot !== undefined ? h("span", { class: `dot${extra.dot ? " on" : ""}`, "aria-hidden": "true" }) : null,
          h("span", { class: "nav-label" }, label),
          extra.tag ? h("span", { class: "tag" }, extra.tag) : null,
          count ? h("span", { class: "badge", title: `${count} 个问题` }, String(count)) : null);
      };
      const sidebar = h("nav", { class: "sidebar", "aria-label": "配置导航" },
        navItem({ kind: "overview" }, "概览"),
        navItem({ kind: "failures" }, "失败记录"),
        navItem({ kind: "global" }, "全局设置"),
        navItem({ kind: "routes" }, "路由管理"),
        navItem({ kind: "telegram" }, "Telegram Accounts", { scope: "global", tag: isObj(state.options.global?.telegramAccounts) ? "已配置" : undefined }),
        h("div", { class: "nav-head" }, h("span", {}, "模板"), h("button", { type: "button", class: "mini", title: "新建模板", onClick: addTemplate }, "＋")),
        ...templateNames.value.map((name) => navItem({ kind: "template", name }, name)),
        templateNames.value.length ? null : h("p", { class: "nav-empty" }, "暂无模板"),
        h("div", { class: "nav-head" }, h("span", {}, `供应商 ${providers.value.length}/${globalThis.AutocompactLogic.MAX_PROVIDERS}`), h("button", { type: "button", class: "mini", title: "新建供应商", onClick: addProvider }, "＋")),
        ...providers.value.map(([id, cfg]) => navItem({ kind: "provider", name: id }, String((isObj(cfg) && cfg.name) || id),
          { dot: isObj(cfg) && cfg.enabled !== false, off: isObj(cfg) && cfg.enabled === false, tag: isObj(cfg) ? cfg.protocol as string : undefined })),
        providers.value.length ? null : h("p", { class: "nav-empty" }, "暂无供应商，点击 ＋ 新建"),
        h("div", { class: "nav-head" }, h("span", {}, "高级")),
        navItem({ kind: "json" }, "JSON 源码"));
      let main: ReturnType<typeof h>;
      if (!chrome.revision) {
        main = h("p", { class: "error-text" }, initError.value || "正在读取配置…");
      } else if (state.sel.kind === "overview") {
        main = h(Overview);
      } else if (state.sel.kind === "failures") {
        main = h(Failures);
      } else if (state.sel.kind === "routes") {
        main = h(Routes);
      } else if (state.sel.kind === "telegram") {
        main = h(Telegram);
      } else if (state.sel.kind === "json") {
        main = h(JsonSource, { onReady: (api: { apply(): boolean }) => { jsonApi.value = api; } });
      } else {
        main = h(FormView, {
          key: `${state.sel.kind}:${"name" in state.sel ? state.sel.name ?? "" : ""}:${chrome.renderVersion}`,
          selection: state.sel,
          onRename: (kind: "provider" | "template", from: string, to: string) => renameEntry(kind, from, to),
          onDuplicate: (name: string) => duplicateProvider(name),
          onRemove: (kind: "provider" | "template", name: string) => removeEntry(kind, name),
        });
      }
      return [topbar, h("div", { class: "layout" }, sidebar, h("main", { class: "content" }, [main]))];
    };
  },
});

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
