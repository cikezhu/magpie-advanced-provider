// JSON 源码与签到代码编辑器：词法高亮；所有源码先转义，不解析 HTML 或执行 JS。
globalThis.AutocompactJson = function (deps: PageJsonDeps): PageJson {
  const { L, state, h, fill, main, notices, collapsibleCard, touch, showStatus, setSlots } = deps;
  const { isObj } = L;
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
    setSlots(new Map());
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

  return { escapeHtml, highlight, highlightJavascript, javascriptEditor, renderJson, applyJson };
};
