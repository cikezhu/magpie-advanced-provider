import { rm } from "node:fs/promises";
import { providerStateDir } from "../provider-config.js";
import { hash, SessionLocks, SessionStore } from "../session-store.js";
const key = ({ apiId, apiHash, id }) => hash(JSON.stringify([apiId, apiHash, id]));
function validate(value) {
    if (typeof value.session !== "string" || !value.session.trim() || typeof value.userId !== "string"
        || !/^[1-9]\d*$/.test(value.userId) || Object.keys(value).length !== 2)
        throw new Error("无效的 Telegram 登录记录");
}
export class TelegramSessions {
    store;
    locks;
    constructor(directory = providerStateDir({}, "_telegram")) {
        this.store = new SessionStore(directory);
        this.locks = new SessionLocks(directory);
    }
    // Status can read an atomic snapshot without waiting for a QR login or script.
    async read(binding) {
        await this.store.start();
        const value = await this.store.get("telegram", "user", key(binding));
        if (value !== null)
            validate(value);
        return value;
    }
    async save(binding, value) {
        validate(value);
        await this.store.start();
        await this.store.put("telegram", "user", key(binding), value);
    }
    run(binding, signal, fn) {
        return this.locks.run(key(binding), signal, fn);
    }
    forget(binding, signal) {
        const id = key(binding);
        return this.locks.run(id, signal, () => rm(this.store.path("telegram", "user", id), { force: true }));
    }
}
