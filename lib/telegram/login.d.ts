import { createClient, type TelegramBinding } from "./client.js";
import { TelegramSessions } from "./session.js";
export declare class LoginError extends Error {
    readonly status: number;
    constructor(status: number, message: string);
}
type Completed = {
    state: "saved" | "cancelled" | "expired";
} | {
    state: "failed";
    error: string;
};
type Progress = Completed | {
    state: "starting" | "password" | "verifying";
} | {
    state: "qr";
    image: string;
    expires: number;
};
export declare class TelegramLogins {
    private readonly sessions;
    private readonly factory;
    private accounts;
    private readonly flows;
    private readonly writing;
    constructor(sessions?: TelegramSessions, factory?: typeof createClient);
    configure(registry?: TelegramAccounts): void;
    close(): void;
    private account;
    status(binding: TelegramBinding): Promise<{
        state: "saved" | "empty" | "invalid";
    }>;
    private available;
    forget(binding: TelegramBinding): Promise<{
        readonly state: "empty";
    }>;
    start(binding: TelegramBinding): {
        readonly flowId: string;
        readonly state: "starting";
    };
    private flow;
    poll(flowId: string): Progress;
    password(flowId: string, password: string): Progress;
    cancel(flowId: string): Progress;
    private finish;
    private run;
    private authenticate;
}
export {};
