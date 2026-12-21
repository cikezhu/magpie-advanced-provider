// 失败记录页：展示当天的失败请求（请求/响应详情），支持按供应商、账号与关键字筛选。
import { computed, defineComponent, onMounted, ref } from "vue";
import { h } from "./vnode.ts";
import { pageFetch, isObj } from "./runtime.ts";
import { PageHead, EmptyState } from "./components/page-shell.ts";
import { Input } from "./components/ui/input.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import Icon from "./icons.ts";

export default defineComponent({
  name: "FailuresPage",
  setup() {
    const records = ref<PageObject[]>([]);
    const errorText = ref("");
    const loaded = ref(false);
    const providerFilter = ref("");
    const accountFilter = ref("");
    const search = ref("");

    const providers = computed(() => [...new Set(records.value.map((row) => String(row.providerId ?? "")).filter(Boolean))].sort());
    const accounts = computed(() => [...new Set(records.value.filter((row) => !providerFilter.value || row.providerId === providerFilter.value)
      .map((row) => String(row.accountId ?? "")).filter(Boolean))].sort());
    const rows = computed(() => {
      const query = search.value.trim().toLowerCase();
      return records.value.filter((row) => {
        if (providerFilter.value && row.providerId !== providerFilter.value) return false;
        if (accountFilter.value && row.accountId !== accountFilter.value) return false;
        if (query && !JSON.stringify(row).toLowerCase().includes(query)) return false;
        return true;
      });
    });

    function pre(value: unknown) {
      if (value === null || value === undefined || value === "") return h("span", { class: "hint" }, "（无）");
      return h("pre", { class: "failure-json mono" }, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    }

    onMounted(async () => {
      try {
        const response = await pageFetch("api/failures", {});
        const reply = await response.json();
        if (!response.ok || !isObj(reply) || !Array.isArray(reply.failures)) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : "失败记录读取失败");
        records.value = reply.failures.filter((row: unknown): row is PageObject => isObj(row));
      } catch (error) {
        errorText.value = `失败记录读取失败：${(error as Error).message}`;
      } finally {
        loaded.value = true;
      }
    });

    return () => h("div", { class: "failures-content" },
      h(PageHead, { title: "失败记录", intro: "保留当天的失败请求、网络/HTTP/流中错误和上游原始响应内容，便于定位上游故障；凭据、令牌和认证信息已脱敏。" }),
      h("div", { class: "failure-filters" },
        h(NativeSelect, { "aria-label": "按供应商筛选失败记录", value: providerFilter.value, onChange: (event: Event) => { providerFilter.value = (event.target as HTMLSelectElement).value; accountFilter.value = ""; } },
          h("option", { value: "" }, "全部供应商"), providers.value.map((id) => h("option", { value: id }, id))),
        h(NativeSelect, { "aria-label": "按账号筛选失败记录", value: accountFilter.value, onChange: (event: Event) => { accountFilter.value = (event.target as HTMLSelectElement).value; } },
          h("option", { value: "" }, "全部账号"), accounts.value.map((id) => h("option", { value: id }, id))),
        h(Input, { type: "search", placeholder: "搜索 URL、错误或请求体", "aria-label": "搜索失败记录", value: search.value, onInput: (event: Event) => { search.value = (event.target as HTMLInputElement).value; } }),
        h("span", { class: "hint failure-count" }, `当日失败 ${rows.value.length} / ${records.value.length} 条`)),
      errorText.value ? h("p", { class: "error-text", role: "alert" }, errorText.value) : null,
      !loaded.value && !errorText.value ? h("div", { class: "loading-state" }, h("span", { class: "spinner", "aria-hidden": "true" }), "正在读取失败记录…") : null,
      loaded.value && !errorText.value ? (rows.value.length
        ? h("div", { class: "failure-list" }, rows.value.map((row) => {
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
        }))
        : h(EmptyState, { title: records.value.length ? "没有符合筛选的失败记录" : "今日暂无失败记录", hint: "失败请求的请求信息与上游原始响应按本地日期保留一天；凭据与认证头会脱敏。", icon: h(Icon, { name: "circle-check", size: 20 }) })) : null);
  },
});
