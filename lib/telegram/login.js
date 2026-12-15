import { randomBytes } from "node:crypto";
import { createClient, TelegramProxyError } from "./client.js";
import { TelegramSessions } from "./session.js";
export class LoginError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
function show(login, progress) {
    clearTimeout(login.qrTimer);
    login.qrTimer = undefined;
    login.progress = progress;
}
async function qr(login, token, expires) {
    if (login.progress.state !== "starting" && login.progress.state !== "qr")
        return;
    // A new token, a password request or cancellation supersedes an in-flight render.
    const generation = { state: "starting" };
    show(login, generation);
    if (expires * 1000 <= Date.now())
        return;
    // Keep the PNG encoder off the provider registration path, just like the SDK.
    const { default: QRCode } = await import("qrcode");
    if (login.progress !== generation)
        return;
    const image = await QRCode.toDataURL(`tg://login?token=${token.toString("base64url")}`, {
        type: "image/png", margin: 4, color: { dark: "#000000", light: "#ffffff" },
    });
    const remaining = expires * 1000 - Date.now();
    if (login.progress !== generation || remaining <= 0)
        return;
    login.progress = { state: "qr", image, expires };
    login.qrTimer = setTimeout(() => show(login, { state: "starting" }), remaining);
    login.qrTimer.unref?.();
}
export class TelegramLogins {
    sessions;
    factory;
    accounts = new Map();
    flows = new Map();
    writing = new Set();
    constructor(sessions = new TelegramSessions(), factory = createClient) {
        this.sessions = sessions;
        this.factory = factory;
    }
    // Keep the same account object across unrelated saves. A removed and re-added
    // binding must not revive an old login, status read or queued deletion.
    configure(registry) {
        const next = new Map();
        if (registry) {
            const { apiId, apiHash, accounts } = registry;
            for (const id of accounts) {
                const old = this.accounts.get(id);
                next.set(id, old && old.binding.apiId === apiId && old.binding.apiHash === apiHash ? old : { binding: { id, apiId, apiHash } });
            }
        }
        for (const [id, account] of this.accounts) {
            if (next.get(id) === account)
                continue;
            if (account.login && !this.writing.has(account.login))
                this.finish(account.login, { state: "cancelled" });
            if (account.clearing) {
                clearTimeout(account.clearing.timer);
                account.clearing.controller.abort();
            }
        }
        this.accounts = next;
    }
    close() {
        this.configure();
        for (const login of this.flows.values())
            clearTimeout(login.timer);
        this.flows.clear();
    }
    account(binding, expected) {
        const account = this.accounts.get(binding?.id);
        if (!account || (expected && account !== expected) || account.binding.apiId !== binding.apiId || account.binding.apiHash !== binding.apiHash)
            throw new LoginError(403, "Telegram 账号配置已失效，请从 Magpie 重新打开配置页");
        return account;
    }
    async status(binding) {
        const account = this.account(binding);
        let state;
        try {
            state = await this.sessions.read(account.binding) ? "saved" : "empty";
        }
        catch {
            state = "invalid";
        }
        this.account(binding, account);
        return { state };
    }
    available(binding) {
        const account = this.account(binding);
        if (account.login || account.clearing)
            throw new LoginError(409, "Telegram 账号正在使用中");
        // A non-cancellable write may still own this binding after removal and re-addition.
        for (const login of this.writing) {
            const owner = login.account.binding;
            if (owner.id === binding.id && owner.apiId === binding.apiId && owner.apiHash === binding.apiHash)
                throw new LoginError(409, "正在保存 Telegram 登录");
        }
        return account;
    }
    async forget(binding) {
        const account = this.available(binding);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        timer.unref?.();
        account.clearing = { controller, timer };
        try {
            await this.sessions.forget(account.binding, controller.signal);
        }
        catch {
            this.account(binding, account);
            if (controller.signal.aborted)
                throw new LoginError(409, "Telegram 账号正在使用中");
            throw new LoginError(500, "清除本机 Telegram 登录失败");
        }
        finally {
            clearTimeout(timer);
            account.clearing = undefined;
        }
        this.account(binding, account);
        return { state: "empty" };
    }
    start(binding) {
        const account = this.available(binding);
        const id = randomBytes(32).toString("base64url");
        const login = {
            id, account, controller: new AbortController(), progress: { state: "starting" },
            timer: setTimeout(() => this.finish(login, { state: "expired" }), 180_000),
        };
        login.timer.unref?.();
        account.login = login;
        this.flows.set(id, login);
        void this.run(login);
        return { flowId: id, state: "starting" };
    }
    flow(id) {
        const login = this.flows.get(id);
        if (!login)
            throw new LoginError(410, "Telegram 登录已过期，请重新扫码");
        return login;
    }
    poll(flowId) {
        const login = this.flow(flowId);
        if (login.progress.state === "qr" && login.progress.expires * 1000 <= Date.now())
            show(login, { state: "starting" });
        return login.progress;
    }
    password(flowId, password) {
        const login = this.flow(flowId);
        if (!login.prompt)
            throw new LoginError(409, "当前无法提交两步验证密码");
        if (typeof password !== "string" || !password)
            throw new LoginError(400, "请输入两步验证密码");
        const { resolve } = login.prompt;
        login.prompt = undefined;
        show(login, { state: "verifying" });
        resolve(password);
        return login.progress;
    }
    cancel(flowId) {
        const login = this.flow(flowId);
        if (this.writing.has(login))
            throw new LoginError(409, "正在保存 Telegram 登录");
        this.finish(login, { state: "cancelled" });
        return login.progress;
    }
    finish(login, result) {
        if (login.account.login !== login)
            return;
        login.account.login = undefined;
        this.writing.delete(login);
        clearTimeout(login.timer);
        show(login, result);
        login.controller.abort();
        login.prompt?.reject(login.controller.signal.reason);
        login.prompt = undefined;
        if (this.flows.has(login.id)) {
            login.timer = setTimeout(() => this.flows.delete(login.id), 30_000);
            login.timer.unref?.();
        }
    }
    async run(login) {
        const { account, controller: { signal } } = login;
        try {
            await this.sessions.run(account.binding, signal, async () => {
                const saved = await this.authenticate(login);
                signal.throwIfAborted();
                this.account(account.binding, account);
                // Once the atomic write starts it must finish, even during reconfiguration.
                this.writing.add(login);
                clearTimeout(login.timer);
                await this.sessions.save(account.binding, saved);
                this.finish(login, { state: "saved" });
            });
        }
        catch (error) {
            this.finish(login, { state: "failed", error: error instanceof TelegramProxyError ? error.message : "Telegram 登录失败，请重新扫码" });
        }
    }
    async authenticate(login) {
        const { account: { binding }, controller: { signal } } = login;
        // Neither connect() nor an in-flight RPC necessarily observes abortSignal.
        const { promise: aborted, reject } = Promise.withResolvers();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        let client;
        const signIn = async () => {
            const created = await this.factory(binding, "");
            if (signal.aborted) {
                await created.destroy();
                throw signal.reason;
            }
            client = created;
            await client.connect();
            signal.throwIfAborted();
            const { apiId, apiHash } = binding;
            const user = await client.signInUserWithQrCode({ apiId, apiHash }, {
                abortSignal: signal, qrCode: ({ token, expires }) => qr(login, token, expires),
                password: async () => {
                    signal.throwIfAborted();
                    if (login.progress.state !== "qr" && login.progress.state !== "starting")
                        throw new Error("重复的两步验证请求");
                    show(login, { state: "password" });
                    const { promise, resolve, reject } = Promise.withResolvers();
                    login.prompt = { resolve, reject };
                    return promise;
                },
                onError: async () => true,
            });
            signal.throwIfAborted();
            show(login, { state: "verifying" });
            if (user.className === "UserEmpty" || user.bot || user.deleted)
                throw new Error("请使用 Telegram 个人账号");
            const session = client.session.save();
            if (!session)
                throw new Error("Telegram 登录记录为空");
            return { session, userId: user.id.toString() };
        };
        try {
            return await Promise.race([signIn(), aborted]);
        }
        finally {
            await client?.destroy();
        }
    }
}
