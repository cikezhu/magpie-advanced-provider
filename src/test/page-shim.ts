// 测试适配层：把 happy-dom 的真实元素包装成旧版垫片元素（tag / attrs / children / fire 等），
// 让既有页面用例无需改写即可驱动构建后的 Vue 配置页。
import util from "node:util";

// 旧用例在 fire() 之后同步断言 DOM；Vue 的更新默认在微任务里刷新。
// 在派发事件期间把已兑现 Promise 的 then 回调同步执行，Vue 的 flushJobs 就会立即运行。
let syncFlush = false;
let flushing = false;
const nativeThen = Promise.prototype.then;
function isResolved(p: Promise<unknown>): boolean {
  return /^Promise \{ undefined(?:,| \})/.test(util.inspect(p, { depth: 0, breakLength: Infinity }));
}
// 整个挂载后的测试期间都启用同步刷新：Vue 的 currentFlushPromise 一旦由真实微任务占用，
// 之后的 fire() 就不会再排队刷新；同步执行已兑现 Promise 的回调可避开这个状态。
let syncAlways = false;
export function enableSyncFlush(): void { syncAlways = true; }
export function disableSyncFlush(): void { syncAlways = false; }
Promise.prototype.then = function (this: Promise<unknown>, onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
  if ((syncAlways || syncFlush) && !flushing && isResolved(this)) {
    flushing = true;
    try { onFulfilled?.(undefined); } catch (error) { console.error(error); } finally { flushing = false; }
    return undefined as never;
  }
  return nativeThen.call(this, onFulfilled, onRejected) as never;
} as typeof Promise.prototype.then;

export interface Shim {
  el: Element;
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: Shim[];
  readonly text: string;
  readonly textContent: string;
  readonly className: string;
  value: string;
  type: string;
  readonly html: string;
  innerHTML: string;
  readonly hidden: boolean;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly selected: boolean;
  scrollTop: number;
  readonly dataset: Record<string, string>;
  readonly parentElement: Shim | undefined;
  fire(name: string, value?: string): unknown;
  files?: { name: string; size: number; text(): Promise<string> }[];
  focus(): void;
}

function textShim(node: Text): Shim {
  return {
    el: node as unknown as Element,
    tag: "#text",
    attrs: {},
    children: [],
    text: node.textContent ?? "",
    textContent: node.textContent ?? "",
    className: "",
    value: "",
    type: "",
    html: "",
    innerHTML: "",
    hidden: false,
    disabled: false,
    open: false,
    selected: false,
    scrollTop: 0,
    dataset: {},
    parentElement: undefined,
    fire() { return undefined; },
    focus() {},
  };
}

/** 包装真实 DOM 元素；children 按 DOM 顺序返回直属子元素（文本节点合成 #text）。 */
const fakeFiles = new WeakMap<Element, Shim["files"]>();

let fireSettle: (resolve: () => void) => void = (resolve) => setTimeout(resolve, 20);

/** 同步刷新地派发事件（visibilitychange 等），让 Vue 在返回前完成 DOM 更新。 */
export function dispatchSync(target: EventTarget, name: string): void {
  const event = new (globalThis as unknown as { Event: typeof Event }).Event(name, { bubbles: true, cancelable: true });
  syncFlush = true;
  try { target.dispatchEvent(event); } finally { syncFlush = false; }
}

/** 驱动注入：fire() 返回的 Promise 用它来调度收尾等待。 */
export function setFireSettle(schedule: (resolve: () => void) => void): void {
  fireSettle = schedule;
}

export function makeShim(el: Element, window: Window): Shim {
  const tag = el.tagName.toLowerCase();
  const shim: Shim = {
    el,
    tag,
    get attrs(): Record<string, string> {
      const attrs: Record<string, string> = {};
      for (const attr of Array.from(el.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    },
    get children(): Shim[] {
      const out: Shim[] = [];
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 1) out.push((child as Element & { __shim?: Shim }).__shim ??= makeShim(child as Element, window));
        else if (child.nodeType === 3 && child.textContent?.trim()) out.push(textShim(child as Text));
      }
      return out;
    },
    get text(): string { return el.textContent ?? ""; },
    get textContent(): string { return el.textContent ?? ""; },
    get className(): string { return (el.getAttribute("class") ?? ""); },
    get value(): string {
      // 旧垫片把 number 输入框的值按数字保存，断言按数字比较；这里保持同样的读法。
      if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "number") {
        const raw = (el as HTMLInputElement).value;
        return (raw === "" ? "" : Number(raw)) as unknown as string;
      }
      return (el as HTMLInputElement).value ?? "";
    },
    set value(v: string) { (el as HTMLInputElement).value = v; },
    get type(): string { return (el as HTMLInputElement).type ?? ""; },
    set type(v: string) { (el as HTMLInputElement).type = v; },
    get html(): string { return el.innerHTML; },
    get innerHTML(): string { return el.innerHTML; },
    set innerHTML(v: string) { el.innerHTML = v; },
    get hidden(): boolean { return (el as HTMLElement).hidden === true || el.hasAttribute("hidden"); },
    get disabled(): boolean { return (el as HTMLButtonElement).disabled === true; },
    get open(): boolean {
      if (el.tagName === "DETAILS") return (el as HTMLDetailsElement).open;
      return (el as HTMLDialogElement).open ?? false;
    },
    get selected(): boolean { return (el as HTMLOptionElement).selected === true; },
    get scrollTop(): number { return (el as HTMLElement).scrollTop ?? 0; },
    set scrollTop(v: number) { (el as HTMLElement).scrollTop = v; },
    get dataset(): Record<string, string> { return (el as HTMLElement).dataset as unknown as Record<string, string>; },
    get parentElement(): Shim | undefined {
      return el.parentElement ? ((el.parentElement as Element & { __shim?: Shim }).__shim ??= makeShim(el.parentElement, window)) : undefined;
    },
    get files() { return ((el as HTMLInputElement).files as unknown as Shim["files"]) ?? fakeFiles.get(el); },
    set files(value) {
      fakeFiles.set(el, value);
      // 事件回调读的是真实元素的 files；在实例上覆盖为用例给定的文件列表。
      try { Object.defineProperty(el, "files", { value, configurable: true }); } catch { /* 只读时由 fakeFiles 兜底 */ }
    },
    fire(name: string, value?: string): unknown {
      if (value !== undefined) (el as HTMLInputElement).value = value;
      const event = new (window as unknown as { Event: typeof Event }).Event(name, { bubbles: true, cancelable: true });
      syncFlush = true;
      try { el.dispatchEvent(event as never); } finally { syncFlush = false; }
      // await fire() 的用例等待异步请求（保存、重启、扫码轮询）完成：先让出一轮宏任务，
      // 使事件处理器里已排队的微任务（fetch → json → 渲染）全部跑完。用原生定时器，
      // 以免被用例注入的假 setTimeout 卡住。
      return { then(resolve: (value?: unknown) => void) { fireSettle(() => resolve(undefined)); } };
    },
    focus() { (el as HTMLElement).focus?.(); },
  };
  return shim;
}
