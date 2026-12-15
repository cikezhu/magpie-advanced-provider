import { rm } from "node:fs/promises";
import { providerStateDir } from "../provider-config.ts";
import { hash, SessionLocks, SessionStore } from "../session-store.ts";
import type { TelegramBinding } from "./client.ts";

type Saved = { session: string; userId: string };
const key = ({ apiId, apiHash, id }: TelegramBinding) => hash(JSON.stringify([apiId, apiHash, id]));

function validate(value: Saved) {
  if (typeof value.session !== "string" || !value.session.trim() || typeof value.userId !== "string"
    || !/^[1-9]\d*$/.test(value.userId) || Object.keys(value).length !== 2) throw new Error("无效的 Telegram 登录记录");
}

export class TelegramSessions {
  private readonly store: SessionStore;
  private readonly locks: SessionLocks;

  constructor(directory = providerStateDir({}, "_telegram")) {
    this.store = new SessionStore(directory);
    this.locks = new SessionLocks(directory);
  }

  // Status can read an atomic snapshot without waiting for a QR login or script.
  async read(binding: TelegramBinding): Promise<Saved | null> {
    await this.store.start();
    const value = await this.store.get<Saved>("telegram", "user", key(binding));
    if (value !== null) validate(value);
    return value;
  }

  async save(binding: TelegramBinding, value: Saved): Promise<void> {
    validate(value);
    await this.store.start();
    await this.store.put("telegram", "user", key(binding), value);
  }

  run<T>(binding: TelegramBinding, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(key(binding), signal, fn);
  }

  forget(binding: TelegramBinding, signal: AbortSignal): Promise<void> {
    const id = key(binding);
    return this.locks.run(id, signal, () => rm(this.store.path("telegram", "user", id), { force: true }));
  }
}
