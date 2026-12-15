import type * as Teleproto from "teleproto";
export interface TelegramBinding {
    id: string;
    apiId: number;
    apiHash: string;
}
export declare class TelegramProxyError extends Error {
    constructor();
}
export declare function createClient(binding: TelegramBinding, saved: string): Promise<Teleproto.TelegramClient>;
