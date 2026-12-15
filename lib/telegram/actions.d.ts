import type { TelegramActions } from "../checkin/types.js";
import { createClient, type TelegramBinding } from "./client.js";
import { TelegramSessions } from "./session.js";
export declare function telegramFailure(error: unknown): string | undefined;
export declare function withTelegram<T>(binding: TelegramBinding, signal: AbortSignal, secrets: string[], run: (actions: TelegramActions) => Promise<T>, sessions?: TelegramSessions, factory?: typeof createClient): Promise<T>;
