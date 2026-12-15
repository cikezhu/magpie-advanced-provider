import type { JsonObject } from "../types.ts";
import type { CheckinContext, CheckinResult, PanelCheckin } from "./types.ts";

export type { JsonObject } from "../types.ts";
export type { CheckinContext, CheckinResult, CheckinSession } from "./types.ts";

export interface PresetContext extends CheckinContext {
  readonly stateDir: string;
  readonly http1Only?: boolean;
  redact(value: string): void;
  withSession(run: PanelCheckin): Promise<CheckinResult>;
}

export interface CheckinPreset {
  run(ctx: PresetContext): Promise<CheckinResult>;
}

export function definePreset(preset: CheckinPreset): CheckinPreset {
  return preset;
}

export function definePanelPreset(run: PanelCheckin): CheckinPreset {
  return definePreset({ run: ctx => ctx.withSession(run) });
}

export type PanelResponse = { status: number; message: string; reason: string } & (
  | { ok: true; data: JsonObject }
  | { ok: false; data?: JsonObject }
);

export function panelResponse(status: number, ok: boolean, data: JsonObject | undefined, message: string, reason = ""): PanelResponse {
  return ok && data !== undefined ? { status, ok: true, data, message, reason }
    : { status, ok: false, data, message, reason };
}
