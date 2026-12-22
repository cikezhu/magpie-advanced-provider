import { join } from "node:path";
import { providerStateDir, type CheckinConfig, type ProviderConfig } from "../provider-config.ts";
import { hash, SessionLocks, SessionStore } from "../session-store.ts";
import type { CheckinContext, CheckinSession, CheckinTokens, PanelCheckin } from "./types.ts";

// Separate from inference auth and conversation records. Configured seed changes
// select a new record; rotated tokens never overwrite the user's configuration.
export interface CheckinSessionIdentity {
  config: ProviderConfig;
  providerId: string;
  baseURL: string;
  preset: string;
  credential: string;
}

export async function readCheckinSession({ config, providerId, baseURL, preset, credential }: CheckinSessionIdentity): Promise<CheckinTokens | null> {
  const initial = { accessToken: "", refreshToken: credential.trim() };
  if (!initial.refreshToken) return null;
  const directory = join(providerStateDir(config, providerId), "checkin");
  const store = new SessionStore(directory);
  const namespace = hash(JSON.stringify([providerId, baseURL, preset]));
  const id = hash(JSON.stringify(initial));
  const saved = await store.get<unknown>(namespace, "panel-auth", id);
  if (saved === null) return null;
  if (!saved || typeof saved !== "object" || typeof (saved as CheckinTokens).accessToken !== "string"
    || !(saved as CheckinTokens).accessToken.trim() || typeof (saved as CheckinTokens).refreshToken !== "string"
    || !(saved as CheckinTokens).refreshToken.trim()
    || ((saved as CheckinTokens).accessExpiresAt !== undefined && !Number.isFinite((saved as CheckinTokens).accessExpiresAt))) {
    throw new Error("Invalid checkin session");
  }
  const { accessToken, refreshToken, accessExpiresAt } = saved as CheckinTokens;
  return { accessToken, refreshToken, ...(accessExpiresAt === undefined ? {} : { accessExpiresAt }) };
}

export async function withCheckinSession(config: ProviderConfig, ctx: CheckinContext, secrets: string[], fn: PanelCheckin) {
  const initial = { accessToken: "", refreshToken: ctx.credential.trim() };
  if (!initial.refreshToken) return fn(ctx, initial);
  const directory = join(providerStateDir(config), "checkin");
  const store = new SessionStore(directory), locks = new SessionLocks(directory);
  const { preset } = config.checkin as Extract<CheckinConfig, { type: "preset" }>;
  const namespace = hash(JSON.stringify([ctx.id, ctx.baseURL, preset]));
  const id = hash(JSON.stringify(initial));
  await store.start();
  return locks.run(namespace, ctx.signal, async () => {
    const saved = await store.get(namespace, "panel-auth", id) as CheckinTokens | null;
    if (saved && (typeof saved.accessToken !== "string" || !saved.accessToken.trim()
      || typeof saved.refreshToken !== "string" || !saved.refreshToken.trim())) throw new Error("Invalid checkin session");
    const session: CheckinSession = { ...(saved ?? initial) };
    secrets.push(session.accessToken, session.refreshToken);
    session.save = async (tokens) => {
      secrets.push(tokens.accessToken, tokens.refreshToken);
      // Complete the atomic write even if the deadline fired while a rotating
      // refresh response was arriving; never perform panel actions before save.
      await store.put(namespace, "panel-auth", id, tokens);
      Object.assign(session, tokens);
      ctx.signal.throwIfAborted();
    };
    return fn(ctx, session);
  });
}
