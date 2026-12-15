import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "./client.js";
import { TelegramSessions } from "./session.js";
const loginRequired = "请在 Telegram Accounts 重新扫码登录";
const connectionFailed = "Telegram 连接失败";
const invalidArgument = "Telegram 操作参数无效";
const invalidButton = "Telegram 回调按钮不可用";
const inactive = "Telegram 签到已结束";
// A script may modify and rethrow an error. Only publish the original safe text.
const failures = new WeakMap();
function failure(message) {
    const error = new Error(message);
    failures.set(error, message);
    return error;
}
export function telegramFailure(error) { return failures.get(error); }
function sdkFailure(error, fallback) {
    const rpc = error;
    return failure(rpc?.code === 401 || rpc?.errorMessage === "AUTH_KEY_DUPLICATED" ? loginRequired : fallback);
}
function requireText(value) {
    if (typeof value !== "string" || !value.trim())
        throw failure(invalidArgument);
}
function requireId(value) {
    if (!Number.isSafeInteger(value) || value <= 0)
        throw failure(invalidArgument);
}
async function destroy(client) {
    try {
        await client.destroy();
    }
    catch {
        throw failure(connectionFailed);
    }
}
export function withTelegram(binding, signal, secrets, run, sessions = new TelegramSessions(), factory = createClient) {
    secrets.push(binding.apiHash);
    return sessions.run(binding, signal, async () => {
        const finished = new AbortController();
        const active = () => {
            if (signal.aborted || finished.signal.aborted)
                throw failure(inactive);
        };
        let client, connecting;
        async function open() {
            const saved = await sessions.read(binding).catch(() => { throw failure(loginRequired); });
            active();
            if (!saved)
                throw failure(loginRequired);
            secrets.push(saved.session);
            const created = await factory(binding, saved.session).catch(() => { throw failure(loginRequired); });
            // The dynamic import may finish after the script or its deadline.
            if (finished.signal.aborted || signal.aborted) {
                await destroy(created);
                throw failure(inactive);
            }
            client = created;
            await client.connect().catch(error => { throw sdkFailure(error, connectionFailed); });
            active();
            const user = await client.getMe().catch(error => { throw sdkFailure(error, connectionFailed); });
            active();
            if (user.bot || user.id.toString() !== saved.userId)
                throw failure(loginRequired);
            return client;
        }
        async function perform(peer, fn) {
            active();
            requireText(peer);
            try {
                const ready = await (connecting ??= open());
                active();
                const result = await fn(ready);
                active();
                return result;
            }
            catch (error) {
                active();
                if (telegramFailure(error))
                    throw error;
                throw sdkFailure(error, "Telegram 操作失败");
            }
        }
        async function copyMessage(message) {
            active();
            const buttons = [];
            for (const row of await message.getButtons() ?? []) {
                const labels = [];
                for (const button of row)
                    if (button.data !== undefined)
                        labels.push(button.text);
                if (labels.length)
                    buttons.push(labels);
            }
            return { id: message.id, text: message.rawText ?? "", out: !!message.out, buttons };
        }
        const actions = {
            async sendMessage(peer, text) {
                requireText(text);
                return perform(peer, async (client) => copyMessage(await client.sendMessage(peer, { message: text, formattingEntities: [], linkPreview: false })));
            },
            async getMessages(peer, limit = 10) {
                if (!Number.isInteger(limit) || limit < 1 || limit > 100)
                    throw failure(invalidArgument);
                return perform(peer, async (client) => {
                    const messages = await client.getMessages(peer, { limit });
                    return Promise.all(messages.map(copyMessage));
                });
            },
            async waitForReply(peer, afterId) {
                requireId(afterId);
                return perform(peer, async (client) => {
                    let cursor = afterId;
                    for (;;) {
                        active();
                        const messages = await client.getMessages(peer, { minId: cursor, reverse: true, limit: 100 });
                        active();
                        for (const message of messages) {
                            if (message.id <= cursor)
                                continue;
                            if (!message.out)
                                return copyMessage(message);
                            cursor = message.id;
                        }
                        if (messages.length < 100)
                            await delay(1000, undefined, { signal: finished.signal });
                    }
                });
            },
            async clickButton(peer, messageId, text) {
                requireId(messageId);
                requireText(text);
                return perform(peer, async (client) => {
                    // With ids, teleproto returns undefined for a missing message or another chat.
                    const [message] = await client.getMessages(peer, { ids: messageId });
                    active();
                    if (message?.id !== messageId)
                        throw failure(invalidButton);
                    const rows = await message.getButtons() ?? [];
                    active();
                    let match;
                    for (const row of rows)
                        for (const button of row) {
                            if (button.data === undefined || button.text !== text)
                                continue;
                            if (match)
                                throw failure(invalidButton);
                            match = button;
                        }
                    if (!match)
                        throw failure(invalidButton);
                    const original = match.button;
                    if ("type" in original && "requiresPassword" in original.type && original.type.requiresPassword)
                        throw failure(invalidButton);
                    const answer = await match.click({});
                    if (!answer || typeof answer === "string" || answer.className !== "messages.BotCallbackAnswer")
                        throw failure(invalidButton);
                    return answer.message ?? "";
                });
            },
        };
        // SessionLocks cancels waiters only. A noncooperative script must also lose
        // its capabilities and release the acquired account lock on timeout.
        active();
        const stopped = Promise.withResolvers();
        const abort = () => stopped.reject(failure(inactive));
        signal.addEventListener("abort", abort, { once: true });
        try {
            return await Promise.race([stopped.promise, run(Object.freeze(actions))]);
        }
        finally {
            signal.removeEventListener("abort", abort);
            finished.abort();
            if (client)
                await destroy(client);
        }
    });
}
