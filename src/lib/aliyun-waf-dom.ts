import { createWafBrowserUserAgent, wafBrowserChromeVersion, type WafHttpRequest, type WafHttpResponse } from "./aliyun-waf-http.ts";

export interface WafDomOptions {
  url: string;
  metaAa: string;
  metaBb: string;
  textarea: string;
  traceId: string;
  userAgent?: string;
  signal?: AbortSignal;
  request: WafHttpRequest;
  fetchScript: (url: string) => Promise<string>;
  onVerify: (result: { certifyId: string; verifyCode?: string }) => void;
  onVerifyError: (error: Error) => void;
  onVerifyRequest: () => void;
}

export interface WafDom {
  window: any;
  installXhr(): void;
  hasVerifyRequest(): boolean;
  close(): Promise<void>;
}

function Plugin(this: any, name: string, filename: string, description: string) {
  this.name = name;
  this.filename = filename;
  this.description = description;
  this.length = 1;
}

Object.defineProperty(Plugin.prototype, "item", {
  value(this: any, index: number) {
    return index === 0 ? this : null;
  },
});
Object.defineProperty(Plugin.prototype, "namedItem", {
  value(this: any, name: string) {
    return name === this.name ? this : null;
  },
});
Object.defineProperty(Plugin.prototype, Symbol.toStringTag, { value: "Plugin" });

function MimeType(this: any, type: string, suffixes: string, description: string, enabledPlugin: unknown) {
  this.type = type;
  this.suffixes = suffixes;
  this.description = description;
  this.enabledPlugin = enabledPlugin;
}
Object.defineProperty(MimeType.prototype, Symbol.toStringTag, { value: "MimeType" });

function PluginArray(this: any, items: unknown[]) {
  for (let index = 0; index < items.length; index++) {
    this[index] = items[index];
    this[(items[index] as { name: string }).name] = items[index];
  }
  this.length = items.length;
}
Object.defineProperty(PluginArray.prototype, "item", {
  value(this: any, index: number) {
    return this[index] ?? null;
  },
});
Object.defineProperty(PluginArray.prototype, "namedItem", {
  value(this: any, name: string) {
    return Object.prototype.hasOwnProperty.call(this, name) ? this[name] : null;
  },
});
Object.defineProperty(PluginArray.prototype, "refresh", { value() {} });
Object.defineProperty(PluginArray.prototype, Symbol.toStringTag, { value: "PluginArray" });

function MimeTypeArray(this: any, items: unknown[]) {
  for (let index = 0; index < items.length; index++) {
    this[index] = items[index];
    this[(items[index] as { type: string }).type] = items[index];
  }
  this.length = items.length;
}
Object.defineProperty(MimeTypeArray.prototype, "item", {
  value(this: any, index: number) {
    return this[index] ?? null;
  },
});
Object.defineProperty(MimeTypeArray.prototype, "namedItem", {
  value(this: any, name: string) {
    return Object.prototype.hasOwnProperty.call(this, name) ? this[name] : null;
  },
});
Object.defineProperty(MimeTypeArray.prototype, Symbol.toStringTag, { value: "MimeTypeArray" });

function makeCanvasContext(canvas: unknown, type: unknown) {
  const noop = () => {};
  if (String(type).toLowerCase().includes("webgl")) {
    const debugInfo = { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };
    const gl = {
      canvas,
      VENDOR: 0x1f00,
      RENDERER: 0x1f01,
      VERSION: 0x1f02,
      SHADING_LANGUAGE_VERSION: 0x8b8c,
      getExtension(name: unknown) {
        return String(name).includes("WEBGL_debug_renderer_info") ? debugInfo : null;
      },
      getSupportedExtensions() {
        return ["WEBGL_debug_renderer_info", "OES_texture_float", "WEBGL_lose_context"];
      },
      getParameter(param: number) {
        switch (param) {
          case 0x1f00:
          case 0x9245:
            return "Google Inc. (Intel)";
          case 0x1f01:
          case 0x9246:
            return "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)";
          case 0x1f02:
            return "WebGL 1.0 (OpenGL ES 2.0 Chromium)";
          case 0x8b8c:
            return "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)";
          default:
            return 4096;
        }
      },
      getShaderPrecisionFormat() {
        return { rangeMin: 127, rangeMax: 127, precision: 23 };
      },
    };
    return new Proxy(gl, {
      get(target, property) {
        if (property in target) return (target as Record<PropertyKey, unknown>)[property];
        return noop;
      },
    });
  }
  const context = {
    canvas,
    measureText(text: unknown) {
      return { width: String(text ?? "").length * 7 };
    },
    getImageData(_x: number, _y: number, width: number, height: number) {
      return { data: new Uint8ClampedArray(Math.max(1, width * height * 4)), width, height };
    },
    createLinearGradient() {
      return { addColorStop: noop };
    },
    createRadialGradient() {
      return { addColorStop: noop };
    },
    createPattern() {
      return {};
    },
    fillText: noop,
    strokeText: noop,
    fillRect: noop,
    clearRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    save: noop,
    restore: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    drawImage: noop,
  };
  return new Proxy(context, {
    get(target, property) {
      if (property in target) return (target as Record<PropertyKey, unknown>)[property];
      return noop;
    },
    set(target, property, value) {
      (target as Record<PropertyKey, unknown>)[property] = value;
      return true;
    },
  });
}

function rawHeaders(response: WafHttpResponse) {
  let text = `HTTP/1.1 ${response.status} ${response.statusText || "OK"}\r\n`;
  for (const [name, value] of response.headers) text += `${name}: ${value}\r\n`;
  return text + "\r\n";
}

function addHeader(headers: Record<string, string>, name: string, value: string) {
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) headers[name] = value;
}

export async function createAliyunWafDom(options: WafDomOptions): Promise<WafDom> {
  const { Window } = await import("happy-dom");
  const window: any = new Window({
    url: options.url,
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  const origin = new URL(options.url).origin;
  const browserUserAgent = options.userAgent ?? createWafBrowserUserAgent();
  const chromeVersion = wafBrowserChromeVersion(browserUserAgent);
  const chromeMajor = chromeVersion.split(".")[0];
  let verifyRequested = false;
  try {
    let eventTargetPrototype: any = Object.getPrototypeOf(window.document.body);
    while (eventTargetPrototype && !Object.prototype.hasOwnProperty.call(eventTargetPrototype, "addEventListener")) {
      eventTargetPrototype = Object.getPrototypeOf(eventTargetPrototype);
    }
    if (eventTargetPrototype) {
      const originalAddEventListener = eventTargetPrototype.addEventListener;
      eventTargetPrototype.addEventListener = function addEventListener(this: unknown, type: string, listener: unknown, eventOptions?: unknown) {
        if (listener == null) return;
        return originalAddEventListener.call(this, type, listener, eventOptions);
      };
    }
  } catch {}

  try {
    const originalJoin = window.Array.prototype.join;
    window.Array.prototype.join = function join(separator?: string) {
      try {
        if (this != null && this.length === 155 && typeof this[0] === "string" && this[0].includes("W.10056")) {
          this[20] = "102";
          this[22] = "32";
          this[88] = "\"MCMwIzAjMCMwIzAjMCMwIzAjMCMwIzAjMCMwIzAjMCMwIzAjMCMwIzEjMSMxMTExMTExMDExMTExMTExMTExMTExMTExMQ==\"";
          this[89] = "1";
          this[90] = "1";
          this[91] = "true";
          if (this[133] === "\"nodedata\"") this[133] = "\"\"";
        }
      } catch {}
      return originalJoin.call(this, separator);
    };
  } catch {}

  for (const name of ["alert", "confirm", "prompt", "moveBy", "moveTo", "resizeBy", "resizeTo", "scroll", "scrollBy", "scrollTo", "close", "focus", "blur", "print"]) {
    window[name] = name === "confirm" ? () => true : name === "prompt" ? () => null : () => {};
  }
  window.open = () => null;
  if (!window.Option) {
    window.Option = function Option(this: any, text?: unknown, value?: unknown, defaultSelected?: unknown, selected?: unknown) {
      const option = window.document.createElement("option");
      if (text !== undefined) option.textContent = String(text);
      if (value !== undefined) option.value = String(value);
      option.defaultSelected = Boolean(defaultSelected);
      option.selected = Boolean(selected);
      return option;
    };
    window.Option.prototype = window.HTMLOptionElement?.prototype;
  }
  window.Worker = class Worker {
    onmessage: unknown = null;
    onerror: unknown = null;
    postMessage() {}
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  };

  const navigatorValues: Record<string, unknown> = {
    language: "zh-CN",
    browserLanguage: "zh-CN",
    appName: "Netscape",
    appCodeName: "Mozilla",
    appVersion: browserUserAgent.replace(/^Mozilla\//, ""),
    platform: "Win32",
    vendor: "Google Inc.",
    vendorSub: "",
    product: "Gecko",
    productSub: "20030107",
    languages: ["zh-CN", "zh"],
    webdriver: false,
    hardwareConcurrency: 24,
    maxTouchPoints: 2,
    pdfViewerEnabled: true,
    cookieEnabled: true,
    onLine: true,
    doNotTrack: null,
    mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia: async () => null,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    getBattery: () => Promise.resolve({
      charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1,
      onchargingchange: null, onchargingtimechange: null, ondischargingtimechange: null, onlevelchange: null,
    }),
    javaEnabled: () => false,
    storage: { estimate: async () => ({ quota: 300000000000, usage: 0 }), persist: async () => false, persisted: async () => false },
  };
  for (const [key, value] of Object.entries({ ...navigatorValues, userAgent: browserUserAgent })) {
    try {
      Object.defineProperty(window.navigator, key, { configurable: true, get: () => value });
    } catch {}
  }

  window.Plugin = Plugin;
  window.PluginArray = PluginArray;
  window.MimeType = MimeType;
  window.MimeTypeArray = MimeTypeArray;
  const plugins = [
    new (Plugin as any)("PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
    new (Plugin as any)("Chrome PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
    new (Plugin as any)("Chromium PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
    new (Plugin as any)("Microsoft Edge PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
    new (Plugin as any)("WebKit built-in PDF", "internal-pdf-viewer", "Portable Document Format"),
  ];
  const mimeTypes = [
    new (MimeType as any)("application/pdf", "pdf", "Portable Document Format", plugins[0]),
    new (MimeType as any)("text/pdf", "pdf", "Portable Document Format", plugins[0]),
  ];
  const pluginArray = new (PluginArray as any)(plugins);
  const mimeTypeArray = new (MimeTypeArray as any)(mimeTypes);
  for (const [key, value] of Object.entries({ plugins: pluginArray, mimeTypes: mimeTypeArray })) {
    try {
      Object.defineProperty(window.navigator, key, { configurable: true, get: () => value });
    } catch {}
  }
  try {
    Object.defineProperty(window.navigator, "connection", {
      configurable: true,
      get: () => ({ rtt: 100, downlink: 1.5, effectiveType: "4g", saveData: false, onchange: null }),
    });
  } catch {}
  try {
    Object.defineProperty(window.navigator, "userAgentData", {
      configurable: true,
      get: () => ({
        brands: [
          { brand: "Not_A Brand", version: "24" },
          { brand: "Chromium", version: chromeMajor },
          { brand: "Google Chrome", version: chromeMajor },
        ],
        mobile: false,
        platform: "Windows",
        getHighEntropyValues: async () => ({
          architecture: "x86",
          bitness: "64",
          brands: [
            { brand: "Not_A Brand", version: "24" },
            { brand: "Chromium", version: chromeMajor },
            { brand: "Google Chrome", version: chromeMajor },
          ],
          fullVersionList: [
            { brand: "Not_A Brand", version: "24.0.0.0" },
            { brand: "Chromium", version: chromeVersion },
            { brand: "Google Chrome", version: chromeVersion },
          ],
          mobile: false,
          model: "",
          platform: "Windows",
          platformVersion: "10.0.0",
          uaFullVersion: chromeVersion,
          wow64: false,
        }),
      }),
    });
  } catch {}

  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1284 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 755 });
  Object.defineProperty(window, "outerWidth", { configurable: true, value: 1300 });
  Object.defineProperty(window, "outerHeight", { configurable: true, value: 850 });
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
  Object.defineProperty(window, "chrome", {
    configurable: true,
    value: {
      app: {
        isInstalled: false,
        InstallState: { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" },
        RunningState: { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" },
      },
      runtime: {
        OnInstalledReason: { CHROME_UPDATE: "chrome_update", INSTALL: "install", SHARED_MODULE_UPDATE: "shared_module_update", UPDATE: "update" },
        OnRestartRequiredReason: { APP_UPDATE: "app_update", OS_UPDATE: "os_update", PERIODIC: "periodic" },
        PlatformArch: { ARM: "arm", ARM64: "arm64", MIPS: "mips", MIPS64: "mips64", X86_32: "x86-32", X86_64: "x86-64" },
        PlatformNaclArch: { ARM: "arm", MIPS: "mips", MIPS64: "mips64", X86_32: "x86-32", X86_64: "x86-64" },
        PlatformOs: { ANDROID: "android", CROS: "cros", LINUX: "linux", MAC: "mac", OPENBSD: "openbsd", WIN: "win" },
        RequestUpdateCheckStatus: { NO_UPDATE: "no_update", THROTTLED: "throttled", UPDATE_AVAILABLE: "update_available" },
      },
      csi: () => {},
      loadTimes: () => {},
    },
  });
  Object.defineProperty(window, "screen", {
    configurable: true,
    value: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0, colorDepth: 24, pixelDepth: 24 },
  });

  window.document.body.innerHTML =
    '<div id="capture-container"><div id="captcha-element"></div><button id="button"></button><div id="_umfp"></div></div>';
  for (const [name, content] of [["aliyun_waf_aa", options.metaAa], ["aliyun_waf_bb", options.metaBb]] as const) {
    if (!content) continue;
    const meta = window.document.createElement("meta");
    meta.name = name;
    meta.content = content;
    window.document.head.appendChild(meta);
  }
  if (options.textarea) {
    const textarea = window.document.createElement("textarea");
    textarea.id = "aliyun_waf_fa9faf9f45";
    textarea.style.display = "none";
    textarea.value = options.textarea;
    window.document.body.appendChild(textarea);
  }

  if (window.HTMLCanvasElement) {
    window.HTMLCanvasElement.prototype.getContext = function getContext(this: unknown, type: unknown) {
      return makeCanvasContext(this, type);
    };
    window.HTMLCanvasElement.prototype.toDataURL = function toDataURL() {
      return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    };
    window.HTMLCanvasElement.prototype.toBlob = function toBlob(this: unknown, callback: (blob: unknown) => void) {
      if (typeof callback === "function") callback(new window.Blob(["canvas"], { type: "image/png" }));
    };
  }
  try {
    if (window.OffscreenCanvas) {
      window.OffscreenCanvas.prototype.getContext = function getContext(this: unknown, type: unknown) {
        return makeCanvasContext(this, type);
      };
    }
  } catch {}

  const elementPrototype = window.HTMLElement.prototype;
  for (const [property, fallback] of [
    ["offsetWidth", 300],
    ["clientWidth", 300],
    ["offsetHeight", 40],
    ["clientHeight", 40],
    ["scrollWidth", 300],
    ["scrollHeight", 40],
  ] as const) {
    try {
      Object.defineProperty(elementPrototype, property, {
        configurable: true,
        get(this: any) {
          if (this === window.document.documentElement || this === window.document.body) {
            if (property.includes("Width")) return 1284;
            if (property.includes("Height")) return 755;
          }
          if (this.id === "aliyunCaptcha-sliding-slider") return 40;
          if (this.id === "aliyunCaptcha-sliding-body") return property.includes("Width") ? 320 : 40;
          return fallback;
        },
      });
    } catch {}
  }
  elementPrototype.getBoundingClientRect = function getBoundingClientRect(this: any) {
    if (this.id === "aliyunCaptcha-sliding-slider") {
      return { x: 464, y: 270.46875, left: 464, top: 270.46875, width: 40, height: 40, right: 504, bottom: 310.46875, toJSON() { return this; } };
    }
    if (this.id === "aliyunCaptcha-sliding-body" || this.id === "aliyunCaptcha-sliding-wrapper") {
      return { x: 464, y: 270.46875, left: 464, top: 270.46875, width: 320, height: 40, right: 784, bottom: 310.46875, toJSON() { return this; } };
    }
    return { x: 0, y: 0, left: 0, top: 0, width: 300, height: 40, right: 300, bottom: 40, toJSON() { return this; } };
  };

  const originalSetTimeout = window.setTimeout.bind(window);
  const animationFrames = new Map<number, ReturnType<typeof setTimeout>>();
  let animationSequence = 1;
  window.requestAnimationFrame = function requestAnimationFrame(callback: (time: number) => void) {
    const id = animationSequence++;
    const timer = originalSetTimeout(() => {
      animationFrames.delete(id);
      callback(window.performance.now());
    }, 16);
    animationFrames.set(id, timer);
    return id;
  };
  window.cancelAnimationFrame = function cancelAnimationFrame(id: number) {
    const timer = animationFrames.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      animationFrames.delete(id);
    }
  };

  let scriptQueue: Promise<void> = Promise.resolve();
  let feilinWrapped = false;
  const wrapFeiLin = () => {
    if (feilinWrapped || !window.FEILIN?.initFeiLin) return;
    feilinWrapped = true;
    const original = window.FEILIN.initFeiLin;
    window.FEILIN.initFeiLin = function initFeiLin(this: unknown, config: unknown, callback: unknown) {
      const wrappedCallback = function wrappedFeiLinCallback(this: unknown, state: string, ...args: unknown[]) {
        if (state === "success") {
          window.__feilinReady = true;
          window.__feilinReadyAt = Date.now();
        }
        return typeof callback === "function" ? callback.apply(this, [state, ...args]) : undefined;
      };
      return original.call(this, config, wrappedCallback);
    };
  };
  const enqueueScript = (value: string, element: any) => {
    scriptQueue = scriptQueue.then(async () => {
      if (options.signal?.aborted) return;
      try {
        const scriptUrl = new URL(value, options.url).href;
        let code = await options.fetchScript(scriptUrl);
        if (value.includes("/FeiLin/")) {
          const marker = "tX=B[rb+[tb][0](10,12)]((~tb?tb:0)(9,16))";
          const replacement = "tX=(function(){var __k=rb+[tb][0](10,12);var __a=(~tb?tb:0)(9,16);if(__k==='hasOwnProperty')return Object.prototype.hasOwnProperty.call(B,__a);return B[__k](__a)})()";
          if (code.includes(marker)) code = code.replace(marker, replacement);
          window.eval(code);
          wrapFeiLin();
        } else {
          window.eval(code);
        }
      } catch (error) {
        try { element.onerror?.(error); } catch {}
      } finally {
        try { element.onload?.(); } catch {}
      }
    });
  };
  const originalCreateElement = window.document.createElement.bind(window.document);
  window.document.createElement = function createElement(tag: string, ...args: unknown[]) {
    const element = originalCreateElement(tag, ...args);
    if (String(tag).toLowerCase() === "script") {
      let source = "";
      Object.defineProperty(element, "src", {
        configurable: true,
        get() {
          return source;
        },
        set(value: string) {
          source = String(value ?? "");
          if (source) enqueueScript(source, element);
        },
      });
    }
    return element;
  };

  class FakeXHR {
    method = "GET";
    url = "";
    headers: Record<string, string> = {};
    responseType = "";
    readyState = 0;
    status = 0;
    statusText = "";
    response: unknown = "";
    responseText = "";
    responseHeaders = "";
    responseHeadersObject: Headers | undefined;
    withCredentials = false;
    onreadystatechange: (() => void) | null = null;
    onload: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((error: unknown) => void) | null = null;
    ontimeout: (() => void) | null = null;
    onprogress: ((event: unknown) => void) | null = null;
    onabort: (() => void) | null = null;
    onloadstart: (() => void) | null = null;
    timeout = 0;
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    addEventListener(type: string, listener: unknown) {
      if (typeof listener !== "function") return;
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener as (...args: unknown[]) => void);
    }
    removeEventListener(type: string, listener: unknown) {
      this.listeners.get(type)?.delete(listener as (...args: unknown[]) => void);
    }
    dispatchEvent(event: { type?: string } | string) {
      const type = typeof event === "string" ? event : String(event?.type ?? "");
      for (const listener of this.listeners.get(type) ?? []) {
        try { listener.call(this, event); } catch {}
      }
      return true;
    }
    emit(type: string, event?: unknown) {
      const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
      if (typeof handler === "function") {
        try { (handler as (...args: unknown[]) => void).call(this, event); } catch {}
      }
      for (const listener of this.listeners.get(type) ?? []) {
        try { listener.call(this, event); } catch {}
      }
    }

    open(method: string, url: string) {
      this.method = method;
      this.url = url;
      this.headers = {};
      this.responseType = "";
      this.readyState = 1;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    getResponseHeader(name: string) {
      return this.responseHeadersObject?.get(name) ?? null;
    }
    getAllResponseHeaders() {
      return this.responseHeaders;
    }
    send(body?: unknown) {
      const entryBody = body == null ? "" : String(body);
      const target = new URL(this.url, options.url);
      const headers = { ...this.headers };
      if (target.origin !== origin) {
        addHeader(headers, "Origin", origin);
        addHeader(headers, "Referer", options.url);
        addHeader(headers, "Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
        addHeader(headers, "Sec-Fetch-Site", "cross-site");
        addHeader(headers, "Sec-Fetch-Mode", "cors");
        addHeader(headers, "Sec-Fetch-Dest", "empty");
        addHeader(headers, "Accept", "*/*");
        addHeader(headers, "sec-ch-ua", `"Not_A Brand";v="24", "Chromium";v="${chromeMajor}", "Google Chrome";v="${chromeMajor}"`);
        addHeader(headers, "sec-ch-ua-mobile", "?0");
        addHeader(headers, "sec-ch-ua-platform", '"Windows"');
        addHeader(headers, "Priority", "u=1, i");
      } else {
        addHeader(headers, "Referer", options.url);
        const cookie = window.document.cookie;
        if (cookie) addHeader(headers, "Cookie", cookie);
      }
      addHeader(headers, "User-Agent", browserUserAgent);
      const isVerify = target.href.includes("-verify.");
      if (isVerify) {
        verifyRequested = true;
        options.onVerifyRequest();
      }
      queueMicrotask(async () => {
        try {
          let response: WafHttpResponse;
          if (target.href.includes("upload.captcha-open-southeast")) {
            response = {
              status: 200,
              statusText: "OK",
              headers: new Headers({ "content-type": "application/json" }),
              body: Buffer.from('{"Success":true}'),
              url: target.href,
            };
          } else {
            response = await options.request(target.href, { method: this.method, headers, body: entryBody, signal: options.signal });
          }
          const text = response.body.toString("utf8");
          this.status = response.status;
          this.statusText = response.statusText || "OK";
          this.readyState = 4;
          this.responseHeadersObject = response.headers;
          this.responseHeaders = rawHeaders(response);
          this.responseText = text;
          this.response = text;
          this.emit("readystatechange");
          this.emit("load");
          this.emit("loadend");
          if (isVerify) {
            let payload: any;
            try { payload = JSON.parse(text); } catch {}
            const result = payload?.Result;
            if (result?.VerifyResult === true && (result.VerifyCode === undefined || result.VerifyCode === "T001")) {
              options.onVerify({
                certifyId: String(result.certifyId || options.traceId),
                verifyCode: typeof result.VerifyCode === "string" ? result.VerifyCode : "T001",
              });
            } else {
              options.onVerifyError(new Error(`WAF 验证未通过（${typeof result?.VerifyCode === "string" ? result.VerifyCode : response.status}）`));
            }
          }
        } catch (error) {
          this.status = 0;
          this.readyState = 4;
          this.emit("readystatechange");
          this.emit("error", error);
          this.emit("loadend");
          if (isVerify) options.onVerifyError(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
  }

  window.fetch = async function fetchStub(input: unknown) {
    const url = typeof input === "string" ? input : (input as { url?: string } | null)?.url;
    if (typeof url === "string" && url.startsWith("data:")) {
      const comma = url.indexOf(",");
      const metadata = comma < 0 ? "" : url.slice(5, comma);
      const payload = comma < 0 ? "" : url.slice(comma + 1);
      const mime = metadata.split(";")[0] || "application/octet-stream";
      const bytes = /;base64/i.test(metadata)
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "utf8");
      const ResponseCtor = window.Response ?? Response;
      return new ResponseCtor(new Uint8Array(bytes), { status: 200, headers: { "content-type": mime } });
    }
    throw new Error("WAF solver 禁止外部 fetch");
  };

  window.__feilinReady = false;
  window.__feilinReadyAt = 0;

  return {
    window,
    installXhr() {
      window.XMLHttpRequest = FakeXHR;
    },
    hasVerifyRequest: () => verifyRequested,
    async close() {
      try {
        await window.happyDOM.close();
      } catch {}
    },
  };
}
