// JSON 源码编辑器与签到代码编辑器（词法高亮；所有源码先转义，不解析 HTML 或执行 JS）。
import { defineComponent, ref, type PropType } from "vue";
import { h } from "./vnode.ts";
import { state, hooks, showStatus, touch } from "./runtime.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
export function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => ESC[c]);
}

// 轻量 JSON 高亮：键、字符串、数字、布尔/null、标点，按词法切分而不解析。
export function highlight(text: string): string {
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
export function highlightJavascript(text: string): string {
  const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|`(?:\\[\s\S]|[^`\\])*`?|\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|try|typeof|var|void|while|yield)\b|\b(?:true|false|null|undefined)\b|\b(?:0[xob][\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?n?)\b|[{}[\]();,.:]/gi;
  let out = "", last = 0;
  for (const match of text.matchAll(re)) {
    const token = match[0];
    const cls = token.startsWith("//") || token.startsWith("/*") ? "tk-comment" : /^["'`]/.test(token) ? "tk-str"
      : /^\d/.test(token) ? "tk-num" : /^(true|false|null|undefined)$/.test(token) ? "tk-lit"
        : /^[\w]+$/.test(token) ? "tk-key" : "tk-punc";
    out += escapeHtml(text.slice(match.index === 0 ? 0 : last)) + `<span class="${cls}">${escapeHtml(token)}</span>`;
    last = match.index! + token.length;
  }
  return out + escapeHtml(text.slice(last)) + "\n ";
}

function scrollSync(pre: HTMLElement | null, area: HTMLTextAreaElement | null): void {
  if (pre && area) { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; }
}

/** 签到代码编辑器：外层容器 .json-editor，内部 pre + textarea 透明叠加。 */
export const CodeEditor = defineComponent({
  name: "CodeEditor",
  props: {
    value: { type: String, required: true },
    label: { type: String, required: true },
    placeholder: String,
    onChange: { type: Function as PropType<(value: string) => void>, required: true },
  },
  setup(props) {
    const pre = ref<HTMLElement | null>(null);
    const area = ref<HTMLTextAreaElement | null>(null);
    return () => h("div", { class: "json-editor code-editor" },
      h("pre", { class: "mono", "aria-hidden": "true", ref: pre, innerHTML: highlightJavascript(props.value) }),
      h("textarea", {
        class: "mono", spellcheck: "false", wrap: "off", "aria-label": props.label, autocapitalize: "off", autocomplete: "off",
        value: props.value, placeholder: props.placeholder, ref: area,
        onInput: (event: Event) => { const value = (event.target as HTMLTextAreaElement).value; props.onChange(value); scrollSync(pre.value, area.value); },
        onScroll: () => scrollSync(pre.value, area.value),
      }));
  },
});

export default defineComponent({
  name: "JsonSourcePage",
  emits: ["ready"],
  setup(_props, { emit }) {
    const area = ref<HTMLTextAreaElement | null>(null);
    const pre = ref<HTMLElement | null>(null);

    function paint(): void {
      if (pre.value && area.value) {
        pre.value.innerHTML = highlight(area.value.value);
        scrollSync(pre.value, area.value);
      }
    }
    function onInput(event: Event): void {
      state.jsonText = (event.target as HTMLTextAreaElement).value;
      paint();
      try {
        const parsed = JSON.parse(state.jsonText);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = parsed;
        showStatus("");
      } catch (error) {
        showStatus(`JSON 格式错误：${(error as Error).message}`, "error");
      }
      touch();
    }
    function apply(): boolean {
      try {
        const parsed = JSON.parse(state.jsonText);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = parsed;
        showStatus("");
        return true;
      } catch (error) {
        showStatus(`JSON 格式错误：${(error as Error).message}`, "error");
        return false;
      }
    }
    emit("ready", { apply });
    hooks.applyJson = apply;

    return () => {
      const text = state.jsonText;
      return h("div", null,
        h(PageHead, {
          title: "JSON 源码",
          intro: "直接编辑完整配置，仅支持严格 JSON（不含注释）。",
          actions: [h(Button, { variant: "outline", size: "sm", onClick: () => {
            if (apply()) { state.jsonText = JSON.stringify(state.options, null, 2); showStatus("已载入表单。"); touch(); }
          } }, "应用")],
        }),
        h("div", { class: "card json-card" },
          h("div", { class: "card-body json-card-body" },
            h("div", { class: "json-editor" },
              h("pre", { class: "json-hl mono", "aria-hidden": "true", ref: pre, innerHTML: highlight(text) }),
              h("textarea", {
                id: "json", class: "mono json-input", spellcheck: "false", wrap: "off", "aria-label": "JSON 源码", value: text, ref: area,
                onInput, onScroll: () => scrollSync(pre.value, area.value),
              })))));
    };
  },
});
