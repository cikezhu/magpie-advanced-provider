import type { TelegramClient } from "teleproto";

export interface TelegramBinding {
  id: string;
  apiId: number;
  apiHash: string;
}

export async function createClient(binding: TelegramBinding, saved: string): Promise<TelegramClient> {
  // Provider registration and ordinary check-ins must not load the Telegram SDK.
  const [{ TelegramClient }, { StringSession }, { Logger, LogLevel }] = await Promise.all([
    import("teleproto"), import("teleproto/sessions"), import("teleproto/extensions/Logger"),
  ]);
  return new TelegramClient(new StringSession(saved), binding.apiId, binding.apiHash, {
    baseLogger: new Logger(LogLevel.NONE), autoReconnect: false, connectionRetries: 1,
    requestRetries: 1, floodSleepThreshold: 0, timeout: 5,
  });
}
