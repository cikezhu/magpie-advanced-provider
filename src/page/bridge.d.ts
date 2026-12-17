import type { JsonObject, Protocol } from "../lib/types.ts";
import type { PresetMetadata } from "../lib/checkin/types.ts";

// Classic scripts share these contracts without adding a module to the page.
declare global {
  type PageObject = JsonObject;
  type PageProtocol = Protocol;
  type PagePreset = PresetMetadata;
  interface TelegramAccounts {
    apiId: number;
    apiHash: string;
    accounts: string[];
  }
  var AutocompactTelegramConfig: {
    problem(value: unknown): string | undefined;
    pagePort(value: unknown): number;
  };
  var CheckinPresets: readonly PagePreset[] | undefined;
  var AutocompactHost: { reload(): Promise<boolean> };
  var AutocompactKit: PageKit;
  var AutocompactShell: (deps: PageShellDeps) => PageShell;
  var AutocompactBasics: (deps: PageBasicsDeps) => PageBasics;
  var AutocompactAccounts: (deps: PageAccountsDeps) => PageAccounts;
  var AutocompactTelegram: (deps: PageTelegramDeps) => PageTelegram;
  var AutocompactJson: (deps: PageJsonDeps) => PageJson;
  var AutocompactRoutes: (deps: PageRoutesDeps) => PageRoutes;
  var AutocompactForm: (deps: PageFormDeps) => PageForm;
  var AutocompactSave: (deps: PageSaveDeps) => PageSave;
  var AutocompactModelEditor: (deps: ModelEditorDeps) => PageModelEditorResult;
}
