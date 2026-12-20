// 配置页 classic 脚本共享的类型与全局契约。TypeScript 仅在类型检查时使用。
type PageEntryKind = "provider" | "template";
type PageFormSelection = { kind: "global"; name?: never } | { kind: PageEntryKind; name: string } | { kind: "routes"; name?: never };
type PageSelection = PageFormSelection | { kind: "telegram"; name?: never } | { kind: "json"; name?: never } | { kind: "overview"; name?: never } | { kind: "failures"; name?: never };
interface PageOptions extends PageObject {
  global?: PageObject;
  templates?: Record<string, PageObject>;
  providers?: Record<string, PageObject>;
}
interface PageState {
  options: PageOptions;
  saved: string;
  sel: PageSelection;
  errors: PageError[];
  jsonText: string;
  open: Map<string, boolean>;
}
interface PageContext {
  kind: PageFormSelection["kind"];
  name?: string;
  layer: PageObject;
  inherited: PageObject;
  set(path: string[], value: unknown): void;
}
interface PageField {
  path: string[];
  label: string;
  own?: boolean;
  wide?: boolean;
  disabled?: boolean;
  noReset?: boolean;
  hint?: string;
}
interface PageListField {
  addLabel: string;
  placeholder?: string;
  label?: string;
  ariaLabel?: string;
  secret?: boolean;
}
interface PageDraft {
  checkin?: PageObject;
  checkinCustomType?: string;
  list?: string[];
  object?: Record<string, PageObject>;
}
type PageChild = Node | string | number | false | null | undefined | PageChild[];
type PageListener<T> = (event: Event & { target: T; currentTarget: T }) => void;
type PageAttrs<T> = {
  [key: string]: string | boolean | number | PageListener<T> | undefined;
  [key: `on${string}`]: PageListener<T> | undefined;
};
type PagePair = [string, unknown];
interface PageSimpleField extends PageField {
  placeholder?: string;
  def?: string | number | boolean;
  rows?: number;
  min?: number;
  max?: number;
}
type PageBasicField = PageSimpleField & (
  | { type: "text" | "cron" | "textarea" | "int" | "ratio" | "balance" | "providerRef"; rerender?: undefined }
  | { type: "bool"; rerender?: boolean }
  | { type: "select"; options: string[]; rerender?: boolean }
);
type PageFormField = PageBasicField | (PageField & PageListField & { type: "urls" })
  | (PageField & { type: "templates" | "headers" | "checkin" | "telegramAccounts" | "keyConfig" | "models" | "prompt" });
interface PageSection { title: string; desc: string; fields: PageFormField[]; collapsed?: boolean; note?: string }
type CredentialSpec = { title: string } & (PagePreset["credential"] | { mode: "none" | "free"; hint?: string });
interface PageTelegramControl { update(reason: string): void; pause(): void; stop(): void }
interface PageElements { sidebar: HTMLElement; main: HTMLElement; status: HTMLOutputElement; save: HTMLButtonElement; revert: HTMLButtonElement; migrate: HTMLButtonElement; restart: HTMLButtonElement }
interface PageShellElements extends PageElements { notices: HTMLDivElement }

interface PageKit {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: PageAttrs<HTMLElementTagNameMap[K]>, ...kids: PageChild[]): HTMLElementTagNameMap[K];
  fill(el: HTMLElement, ...kids: PageChild[]): void;
}
declare var AutocompactKit: {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: PageAttrs<HTMLElementTagNameMap[K]>, ...kids: PageChild[]): HTMLElementTagNameMap[K];
  fill(el: HTMLElement, ...kids: PageChild[]): void;
};

interface PageShell {
  state: PageState;
  errorSlots: Map<string, HTMLSpanElement>;
  revision: string | undefined;
  saving: boolean;
  pendingSync: boolean;
  telegramRows: PageTelegramControl[];
  refreshGlobalCredentials: (() => void) | undefined;
  renderVersion: number;
  discoveredCatalog: Record<string, { providers: string[]; protocols: string[] }>;
  stash: WeakMap<PageObject, PageDraft>;
  checkinRows: Map<HTMLButtonElement, (dirty: boolean) => void>;
  checkinFlights: Set<string>;
  checkinResults: Map<string, { text: string; failed: boolean }>;
  notices: HTMLDivElement;
  portWarning: string;
  showStatus(message: string, kind?: string): void;
  layerOf(sel: PageSelection): PageObject | undefined;
  ensureSelection(): void;
  touch(): void;
  dirtyNow(): boolean;
  pruned(options: PageObject): PageObject;
  errorsFor(scope: PageScope): PageError[];
  scopeOf(sel: PageSelection): PageScope;
  renderSidebar(): void;
  select(sel: PageSelection): void;
  uniqueName(base: string, taken: object): string;
  armed(label: string, action: () => void, className?: string): HTMLButtonElement;
  renderNotices(): void;
  collapsibleCard(key: string, title: string, desc: string | undefined, content: PageChild, options?: { id?: string; open?: boolean; summary?: PageChild }): HTMLElement;
  addTemplate(): void;
  addProvider(): void;
  duplicateProvider(id: string): void;
  removeEntry(kind: PageEntryKind, name: string): void;
  renameEntry(kind: PageEntryKind, from: string, to: string, input: HTMLInputElement): void;
}

interface PageBasics {
  numberOf(input: HTMLInputElement): number | undefined;
  textOf(input: HTMLInputElement | HTMLTextAreaElement): string | undefined;
  field(ctx: PageContext, def: PageField, control: HTMLElement | null): HTMLElement;
  control(ctx: PageContext, def: PageBasicField): HTMLElement;
  simple(ctx: PageContext, def: PageBasicField): HTMLElement;
  cronEditor(value: string | undefined, inherit: string, placeholder: string, commit: (value?: string) => void): HTMLElement;
  listEditor(ctx: PageContext, def: PageListField, data: { read(): string[]; write(items: string[]): void }): HTMLElement;
  urlOrKeyField(ctx: PageContext, def: PageField & PageListField): HTMLElement;
  kvList(read: () => PagePair[], write: (entries: PagePair[]) => void, addLabel: string): HTMLElement;
  secretInput(label: string, value: string | undefined, write: (value: string) => void, options?: { caption?: string; placeholder?: string }): HTMLElement;
}

type BalanceStyle = "openai" | "sub2api" | "newapi" | "anyrouter" | "none";
interface PageAccounts {
  BALANCE_SPECS: Record<BalanceStyle, { name: string; tag: string; summary: string; hint: string }>;
  balanceChoice(value: unknown): BalanceStyle | undefined;
  mergedCheckin(ctx: PageContext): PageObject | undefined;
  customOrLegacy(value: PageObject | undefined): boolean;
  credSpec(checkin: unknown, preset?: PagePreset): CredentialSpec;
  credSummary(spec: CredentialSpec): string;
  credentialBinding(get: () => string | undefined, set: (value?: string) => void, label: string, spec: CredentialSpec, telegramIds?: string[]): HTMLElement | null;
  balanceBinding(read: () => unknown, write: (value?: string) => void, label: string, style: BalanceStyle, note?: string): HTMLElement | null;
  valueEditor(read: () => PageObject[string], write: (value: PageObject[string]) => void, label: string): HTMLDivElement;
  checkinAction(ctx: PageContext, config: PageObject | undefined, index: number, buttons: Set<HTMLButtonElement>): HTMLElement | null;
}

interface PageTelegram {
  telegramAccountsField(ctx: PageContext, def: PageField): HTMLElement;
}

interface PageJson {
  escapeHtml(text: string): string;
  highlight(text: string): string;
  highlightJavascript(text: string): string;
  javascriptEditor(value: string, label: string, placeholder: string, onChange: (value: string) => void): HTMLElement;
  renderJson(): void;
  applyJson(): boolean;
}

interface PageRoutes {
  takeoverObject(create?: boolean): PageObject | undefined;
  renderRoutes(): void;
}

interface PageForm {
  renderForm(selection: PageFormSelection): void;
  renderField(ctx: PageContext, def: PageFormField): HTMLElement;
}

interface PageSave {
  syncHost(): Promise<void>;
  save(): Promise<void>;
  migrateAndSave(): Promise<void>;
  revert(): Promise<void>;
  restartService(): Promise<void>;
}

interface PageModelEditorResult { modelsField(ctx: PageContext, def: PageField): HTMLElement }

interface ModelEditorDeps {
  L: PageLogic;
  state: PageState;
  clone: <T>(value: T) => T;
  stash: WeakMap<PageObject, PageDraft>;
  h: typeof AutocompactKit.h;
  fill: typeof AutocompactKit.fill;
  touch(): void;
  uniqueName(base: string, taken: object): string;
  listEditor: PageBasics["listEditor"];
  field: PageBasics["field"];
  valueEditor: PageAccounts["valueEditor"];
  kvList: PageBasics["kvList"];
  mergedFor: PageLogic["mergedFor"];
  isObj: PageLogic["isObj"];
  asList: PageLogic["asList"];
  getPath: PageLogic["getPath"];
  setPath: PageLogic["setPath"];
  textOf: PageBasics["textOf"];
  numberOf: PageBasics["numberOf"];
  renameKey: PageLogic["renameKey"];
  showStatus(message: string, kind?: string): void;
}

interface PageBasicsDeps {
  L: PageLogic;
  state: PageState;
  h: typeof AutocompactKit.h;
  fill: typeof AutocompactKit.fill;
  touch(): void;
  renderMain(): void;
  getSlots(): Map<string, HTMLSpanElement>;
  balanceChoice(value: unknown): BalanceStyle | undefined;
  BALANCE_SPECS: PageAccounts["BALANCE_SPECS"];
}

interface PageShellDeps {
  L: PageLogic;
  elements: PageShellElements;
  pageToken(): string | undefined;
  reopenPage: string;
  applyJson(): boolean;
  refreshDiscovered(): void;
  renderMain(): void;
}

interface PageAccountsDeps {
  L: PageLogic; state: PageState; h: typeof AutocompactKit.h; fill: typeof AutocompactKit.fill;
  pageFetch(path: string, body: unknown, options?: { keepalive?: boolean }): Promise<Response>;
  field: PageBasics["field"]; touch(): void; renderMain(): void; showStatus(message: string, kind?: string): void;
  secretInput: PageBasics["secretInput"];
  checkinRows: Map<HTMLButtonElement, (dirty: boolean) => void>;
  checkinFlights: Set<string>;
  checkinResults: Map<string, { text: string; failed: boolean }>;
  pageToken(): string | undefined;
  uniqueName(base: string, taken: object): string;
  revision(): string | undefined; saving(): boolean; dirtyNow(): boolean; renderVersion(): number;
}

interface PageTelegramDeps {
  L: PageLogic; state: PageState; h: typeof AutocompactKit.h; field: PageBasics["field"];
  pageFetch(path: string, body: unknown, options?: { keepalive?: boolean }): Promise<Response>;
  secretInput: PageBasics["secretInput"]; numberOf: PageBasics["numberOf"];
  touch(): void; renderMain(): void;
  pageToken(): string | undefined;
  telegramRows: PageTelegramControl[];
  refreshCredential(): void;
  reopenPage: string;
  armed(label: string, action: () => void, className?: string): HTMLButtonElement;
}

interface PageJsonDeps {
  L: PageLogic; state: PageState; h: typeof AutocompactKit.h; fill: typeof AutocompactKit.fill;
  main: HTMLElement; notices: HTMLElement;
  collapsibleCard(key: string, title: string, desc: string | undefined, content: PageChild, options?: { id?: string; open?: boolean; summary?: PageChild }): HTMLElement;
  touch(): void; showStatus(message: string, kind?: string): void; setSlots(slots: Map<string, HTMLSpanElement>): void;
}

interface PageRoutesDeps {
  L: PageLogic;
  state: PageState;
  h: typeof AutocompactKit.h;
  fill: typeof AutocompactKit.fill;
  main: HTMLElement;
  notices: HTMLElement;
  window: Window;
  collapsibleCard(key: string, title: string, desc: string | undefined, content: PageChild, options?: { id?: string; open?: boolean; summary?: PageChild }): HTMLElement;
  setSlots(slots: Map<string, HTMLSpanElement>): void;
  discoveredCatalog(): Record<string, { providers: string[]; protocols: string[] }>;
  textOf: PageBasics["textOf"];
  touch(): void;
  showStatus(message: string, kind?: string): void;
  renderMain(): void;
}

interface PageFormDeps {
  L: PageLogic; state: PageState; h: typeof AutocompactKit.h; fill: typeof AutocompactKit.fill;
  main: HTMLElement; notices: HTMLElement;
  collapsibleCard(key: string, title: string, desc: string | undefined, content: PageChild, options?: { id?: string; open?: boolean; summary?: PageChild }): HTMLElement;
  modelsField(ctx: PageContext, def: PageField): HTMLElement;
  layerOf(sel: PageSelection): PageObject | undefined;
  errorsFor(scope: PageScope): PageError[];
  scopeOf(sel: PageSelection): PageScope;
  renameEntry(kind: PageEntryKind, from: string, to: string, input: HTMLInputElement): void;
  duplicateProvider(id: string): void;
  removeEntry(kind: PageEntryKind, name: string): void;
  armed(label: string, action: () => void, className?: string): HTMLButtonElement;
  setSlots(slots: Map<string, HTMLSpanElement>): void;
  getPath: PageLogic["getPath"];
  setPath: PageLogic["setPath"];
  mergedFor: PageLogic["mergedFor"];
  urlOrKeyField(ctx: PageContext, def: PageField & PageListField): HTMLElement;
  keyConfigField(ctx: PageContext, def: PageField): HTMLElement;
  headersField(ctx: PageContext, def: PageField): HTMLElement;
  promptField(ctx: PageContext, def: PageField): HTMLElement;
  templatesField(ctx: PageContext, def: PageField): HTMLElement;
  checkinField(ctx: PageContext, def: PageField): HTMLElement;
  telegramAccountsField(ctx: PageContext, def: PageField): HTMLElement;
  simple(ctx: PageContext, def: PageBasicField): HTMLElement;
}

interface PageSaveDeps {
  L: PageLogic; state: PageState; showStatus(message: string, kind?: string): void;
  touch(): void; renderMain(): void; pruned(options: PageObject): PageObject; ensureSelection(): void;
  applyJson(): boolean; select(sel: PageSelection): void; scopeOf(sel: PageSelection): PageScope;
  configRequest(action: "get" | "set", body: PageObject): Promise<{ options: PageOptions; revision: string; registrationChanged: boolean }>;
  revision(): string | undefined; setRevision(value: string): void; saving(): boolean; setSaving(value: boolean): void;
  pendingSync(): boolean; setPendingSync(value: boolean): void;
  portWarning(): string; statusText(): string; statusClass(): string; saveButton: HTMLButtonElement;
  dirtyNow(): boolean; pageFetch(path: string, body: unknown, options?: { keepalive?: boolean }): Promise<Response>;
  waitForService(): Promise<boolean>;
}
