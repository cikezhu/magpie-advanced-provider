// 配置页共享的 DOM 构造工具。
(() => {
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

  globalThis.AutocompactKit = { h, fill };
})();
