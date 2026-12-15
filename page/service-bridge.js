"use strict";
(() => {
    if (window === parent) {
        document.addEventListener("DOMContentLoaded", () => { document.body.textContent = "请从 Magpie 打开"; });
        return;
    }
    let nextId = 0, origin;
    const pending = new Map();
    function call(method, params) {
        const id = ++nextId;
        const { promise, resolve, reject } = Promise.withResolvers();
        const timer = window.setTimeout(() => {
            pending.delete(id);
            reject(new Error("Magpie 未响应，请从 Magpie 重新打开配置页"));
        }, 10000);
        pending.set(id, { method, resolve, reject, timer });
        parent.postMessage({ magpie: 1, id, method, params }, origin && origin !== "null" ? origin : "*");
        return promise;
    }
    function paint(theme) {
        const root = document.documentElement;
        root.lang = theme.lang || "en";
        root.dataset.theme = theme.dark ? "dark" : "light";
        root.style.colorScheme = theme.dark ? "dark" : "light only";
        root.toggleAttribute("data-magpie-wall", !!theme.wall);
        for (const [token, value] of Object.entries(theme.tokens ?? {}))
            root.style.setProperty(`--magpie-${token}`, String(value));
    }
    addEventListener("message", (event) => {
        const msg = event.data;
        if (event.source !== parent || msg?.magpie !== 1 || (origin !== undefined && origin !== event.origin))
            return;
        if (msg.event) {
            if (origin !== undefined && msg.event === "theme")
                paint(msg.data);
            if (origin !== undefined && msg.event === "visibility" && !msg.data?.visible)
                dispatchEvent(new Event("magpie-hide"));
            return;
        }
        const entry = pending.get(msg.id);
        if (!entry || !("result" in msg || "error" in msg))
            return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error)
            return entry.reject(new Error("Magpie 操作失败，请从 Magpie 重新打开配置页"));
        if (entry.method === "hello")
            origin = event.origin;
        entry.resolve(msg.result);
    });
    globalThis.magpie = {
        ready: call("hello").then(paint),
        options: {
            get: () => call("options.get"),
            set: (options) => call("options.set", { options }),
        },
    };
})();
