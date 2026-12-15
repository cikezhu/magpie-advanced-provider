import { providerStateDir, type ProviderConfig } from "../provider-config.ts";
import type { CheckinPreset } from "./sdk.ts";
import { withCheckinSession } from "./session.ts";
import type { CheckinContext } from "./types.ts";

export function executePreset(preset: CheckinPreset, config: ProviderConfig, context: CheckinContext, secrets: string[]) {
  return preset.run({
    ...context,
    http1Only: config.http1Only,
    get stateDir() { return providerStateDir(config); },
    redact(value) { secrets.push(value); },
    withSession: run => withCheckinSession(config, context, secrets, run),
  });
}
