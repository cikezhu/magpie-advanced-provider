import { dirname, join } from "node:path";
import { ensurePrivateDirectory } from "../private-files.ts";
import { providerBaseURLs, providerStateDir, type ProviderAccount } from "../provider-config.ts";
import { hash, writePrivateFile } from "../session-store.ts";
import type { CheckinResult } from "./types.ts";

const OUTCOMES: readonly CheckinResult["outcome"][] = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"];
const directoryWrites = new Map<string, Promise<void>>();

// A short-lived lock-like file is unnecessary: each checkpoint is a single
// atomic rename, and the latest terminal result wins.
export function checkinCheckpointFile(account: ProviderAccount, baseURL?: string) {
  const { config, keyId } = account;
  const id = hash(JSON.stringify([config.id, baseURL ?? providerBaseURLs(config)[0], keyId, config.cred!.trim()]));
  return join(providerStateDir(config), "checkin-status", id + ".json");
}

export async function writeCheckinStatus(account: ProviderAccount, baseURL: string | undefined, result: CheckinResult, nextAt?: number): Promise<void> {
  const file = checkinCheckpointFile(account, baseURL);
  const directory = dirname(file);
  const write = (async () => {
    await ensurePrivateDirectory(directory);
    await writePrivateFile(file, JSON.stringify({
      version: 1,
      ...(nextAt === undefined ? {} : { nextAt }),
      result: {
        outcome: result.outcome,
        ...(result.message === undefined ? {} : { message: result.message }),
        ...(result.credit === undefined ? {} : { credit: result.credit }),
        ...(result.streak === undefined ? {} : { streak: result.streak }),
        ...(result.until === undefined ? {} : { until: result.until }),
      },
    }));
  })();
  const previous = directoryWrites.get(directory) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(() => write);
  directoryWrites.set(directory, pending);
  pending.finally(() => { if (directoryWrites.get(directory) === pending) directoryWrites.delete(directory); }).catch(() => {});
  await pending;
}

export function parseCheckinStatus(value: unknown, now = Date.now()): CheckinResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { version?: unknown; result?: unknown; nextAt?: unknown };
  if (record.version !== 1 || !record.result || typeof record.result !== "object" || Array.isArray(record.result)) return undefined;
  if (record.nextAt !== undefined && (typeof record.nextAt !== "number" || !Number.isFinite(record.nextAt))) return undefined;
  if (typeof record.nextAt === "number" && now >= record.nextAt) return undefined;
  const raw = record.result as Record<string, unknown>;
  if (typeof raw.outcome !== "string" || !OUTCOMES.includes(raw.outcome as CheckinResult["outcome"])) return undefined;
  const result: CheckinResult = { outcome: raw.outcome as CheckinResult["outcome"] };
  if (raw.message !== undefined) {
    if (typeof raw.message !== "string") return undefined;
    result.message = raw.message;
  }
  for (const field of ["credit", "streak"] as const) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== "number" || !Number.isFinite(raw[field]) || raw[field] < 0) return undefined;
    result[field] = raw[field] as number;
  }
  if (raw.until !== undefined) {
    if (typeof raw.until !== "string" || !Number.isFinite(Date.parse(raw.until))) return undefined;
    result.until = raw.until;
  }
  return result;
}
