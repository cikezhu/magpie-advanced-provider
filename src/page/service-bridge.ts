(() => {
  let hostTheme = false;
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  function fallback() {
    if (hostTheme) return;
    document.documentElement.dataset.theme = scheme.matches ? "dark" : "light";
    document.documentElement.style.colorScheme = scheme.matches ? "dark" : "light only";
  }
  fallback();
  scheme.addEventListener("change", fallback);
  if (window === parent) return;

  let origin: string | undefined;
  function paint(theme: PageObject) {
    hostTheme = true;
    const root = document.documentElement;
    root.lang = theme.lang || "zh";
    root.dataset.theme = theme.dark ? "dark" : "light";
    root.style.colorScheme = theme.dark ? "dark" : "light only";
    root.toggleAttribute("data-magpie-wall", !!theme.wall);
    for (const [token, value] of Object.entries(theme.tokens ?? {})) root.style.setProperty(`--magpie-${token}`, String(value));
  }
  addEventListener("message", (event) => {
    const msg = event.data;
    if (event.source !== parent || msg?.magpie !== 1 || (origin !== undefined && origin !== event.origin)) return;
    if (origin === undefined) {
      if (msg.id !== 1 || msg.error || !msg.result || typeof msg.result !== "object") return;
      origin = event.origin;
      paint(msg.result);
      return;
    }
    if (msg.event === "theme" && msg.data && typeof msg.data === "object") paint(msg.data);
    if (msg.event === "visibility" && !msg.data?.visible) dispatchEvent(new Event("magpie-hide"));
  });
  parent.postMessage({ magpie: 1, id: 1, method: "hello" }, "*");
})();
