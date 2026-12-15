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
  var magpie: {
    ready: Promise<void>;
    service?: string;
    options: {
      get(): Promise<unknown>;
      set(options: PageObject): Promise<PageObject | null | undefined>;
    };
  };
}
