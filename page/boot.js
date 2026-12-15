"use strict";
(async () => {
    const status = document.querySelector("p");
    if (window === parent) {
        status.textContent = "请从 Magpie 打开";
        return;
    }
    const retry = document.querySelector("button");
    retry.onclick = () => location.reload();
    const failed = () => {
        status.textContent = "无法打开高级供应商，请检查插件是否运行及配置页端口是否可用。";
        retry.hidden = false;
    };
    setTimeout(failed, 10000);
    try {
        await magpie.ready;
        if (!retry.hidden)
            return;
        if (magpie.service) {
            const url = new URL(magpie.service, location.href);
            if (!/^https?:$/.test(url.protocol) || url.origin !== location.origin)
                return failed();
            if (!url.pathname.endsWith("/"))
                url.pathname += "/";
            location.replace(url.href);
        }
        else {
            const options = await magpie.options.get();
            const port = globalThis.AutocompactTelegramConfig.pagePort(options?.pagePort);
            if (retry.hidden)
                location.replace(`http://127.0.0.1:${port}/`);
        }
    }
    catch {
        failed();
    }
})();
