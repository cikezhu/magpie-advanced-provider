import type { TelegramBinding } from "./client.js";
type Saved = {
    session: string;
    userId: string;
};
export declare class TelegramSessions {
    private readonly store;
    private readonly locks;
    constructor(directory?: string);
    read(binding: TelegramBinding): Promise<Saved | null>;
    save(binding: TelegramBinding, value: Saved): Promise<void>;
    run<T>(binding: TelegramBinding, signal: AbortSignal, fn: () => Promise<T>): Promise<T>;
    forget(binding: TelegramBinding, signal: AbortSignal): Promise<void>;
}
export {};
