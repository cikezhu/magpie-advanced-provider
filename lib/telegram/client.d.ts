import type { TelegramClient } from "teleproto";
export interface TelegramBinding {
    id: string;
    apiId: number;
    apiHash: string;
}
export declare function createClient(binding: TelegramBinding, saved: string): Promise<TelegramClient>;
