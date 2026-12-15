import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import "../../page/telegram-config.js";
import { presets } from "./checkin/registry.ts";
import type { ProviderOptions } from "./provider-plugin.ts";
import { LoginError, TelegramLogins } from "./telegram/login.ts";

let active: { port: number; server: Server; logins: TelegramLogins } | undefined;
let changing = Promise.resolve();

export function configurePageLogins(accounts: TelegramAccounts | undefined) {
  active?.logins.configure(accounts);
}

async function stop() {
  if (!active) return;
  const { server, logins } = active;
  active = undefined;
  logins.close();
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

export function closePageService(): Promise<void> {
  return changing = changing.then(stop);
}

export function ensurePageService(options: ProviderOptions): Promise<void> {
  const port = globalThis.AutocompactTelegramConfig.pagePort(options.pagePort);
  return changing = changing.then(async () => {
    if (active?.port === port) return;
    await stop();
    const logins = new TelegramLogins();
    const server = createPageServer(logins);
    const listening = once(server, "listening");
    server.listen(port, "127.0.0.1");
    await listening;
    server.unref();
    active = { port, server, logins };
  }).catch((error: NodeJS.ErrnoException) => {
    console.warn(`配置页端口 ${port}：${error.code ?? "EUNKNOWN"}`);
  });
}

const assets: Record<string, string> = {
  "/index.html": "text/html",
  "/style.css": "text/css",
  "/service-bridge.js": "text/javascript",
  "/presets.js": "text/javascript",
  "/checkin-cron.js": "text/javascript",
  "/telegram-config.js": "text/javascript",
  "/logic.js": "text/javascript",
  "/catalog.js": "text/javascript",
  "/model-editor.js": "text/javascript",
  "/app.js": "text/javascript",
};
const endpoints = /^\/api\/telegram\/(status|start|poll|password|cancel|forget)$/;
const maxBody = 16 * 1024;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, error = "请求无效") {
  json(res, status, { error });
}

async function loginRequest(req: IncomingMessage, res: ServerResponse, logins: TelegramLogins, action: string, token: string, origin: string) {
  const sandbox = req.headers.origin === "null";
  if (!sandbox && req.headers.origin !== origin) return fail(res, 403, "来源无效");
  if (sandbox) res.setHeader("Access-Control-Allow-Origin", "null");
  if (req.method === "OPTIONS" && sandbox) {
    const headers = req.headers["access-control-request-headers"]?.toLowerCase().split(",").map((name) => name.trim());
    if (req.headers["access-control-request-method"] !== "POST" || !headers?.includes("x-page-token") || !headers.includes("content-type")
      || headers.some((name) => name !== "x-page-token" && name !== "content-type")) return fail(res, 403, "预检请求无效");
    res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type, X-Page-Token" });
    return res.end();
  }
  if (req.method !== "POST") return fail(res, 405);
  if (req.headers["x-page-token"] !== token) return fail(res, 403, "请从 Magpie 重新打开配置页");
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return fail(res, 415, "请提交 JSON");
  if (Number(req.headers["content-length"]) > maxBody) return fail(res, 413, "请求过大");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) return fail(res, 413, "请求过大");
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { return fail(res, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(res, 400);
  const count = Object.keys(body).length;
  if (action === "status" || action === "start" || action === "forget") {
    const { id, apiId, apiHash } = body;
    if (count !== 3 || typeof id !== "string" || !id || !Number.isInteger(apiId) || typeof apiHash !== "string") return fail(res, 400);
    return json(res, action === "start" ? 202 : 200, await logins[action]({ id, apiId, apiHash }));
  }
  const { flowId, password } = body;
  if (typeof flowId !== "string" || !flowId) return fail(res, 400);
  if (action === "password") {
    if (count !== 2 || typeof password !== "string" || !password) return fail(res, 400);
    return json(res, 200, await logins.password(flowId, password));
  }
  if (count !== 1) return fail(res, 400);
  json(res, 200, await (action === "poll" ? logins.poll(flowId) : logins.cancel(flowId)));
}

// The boot page is static. The editor's classic scripts are served directly from TS sources.
const scripts = new Map<string, string>();
async function editorScript(path: string) {
  const cached = scripts.get(path);
  if (cached !== undefined) return cached;
  const source = await readFile(new URL(`../page${path.slice(0, -3)}.ts`, import.meta.url), "utf8");
  const Transpiler = globalThis.Bun?.Transpiler;
  const code = Transpiler
    ? new Transpiler({ loader: "ts", target: "browser" }).transformSync(source)
    : (await import("node:module")).stripTypeScriptTypes(source);
  scripts.set(path, code);
  return code;
}

export function createPageServer(logins: TelegramLogins): Server {
  let token: string, host: string, origin: string;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin} 'unsafe-inline'; connect-src 'self' ${origin}; img-src 'self' data:; base-uri 'none'; form-action 'none'`);
    if (req.headers.host !== host && !(host === "127.0.0.1:80" && req.headers.host === "127.0.0.1")) return fail(res, 403, "来源无效");
    const path = req.url === "/" ? "/index.html" : req.url!;
    try {
      const endpoint = endpoints.exec(path);
      if (endpoint) return await loginRequest(req, res, logins, endpoint[1], token, origin);
      if (path.includes("?")) return fail(res, 400);
      if (!Object.hasOwn(assets, path)) return fail(res, 404, "页面不存在");
      if (req.method !== "GET") return fail(res, 405);
      res.setHeader("Content-Type", `${assets[path]}; charset=utf-8`);
      if (path === "/presets.js") {
        const metadata = Array.from(presets.values(), preset => preset.metadata);
        return res.end(`globalThis.CheckinPresets = ${JSON.stringify(metadata)};`);
      }
      if (path.endsWith(".js") && path !== "/catalog.js" && path !== "/telegram-config.js") {
        return res.end(await editorScript(path));
      }
      const data = await readFile(new URL(`../../page${path}`, import.meta.url));
      const html = path === "/index.html";
      res.end(html ? data.toString().replace('name="page-token" content=""', `name="page-token" content="${token}"`) : data);
    } catch (error) {
      if (error instanceof LoginError) fail(res, error.status, error.message);
      else fail(res, 500, "配置页服务异常");
    }
  });
  server.on("listening", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("配置页需要 TCP 端口");
    host = `127.0.0.1:${address.port}`;
    origin = new URL(`http://${host}`).origin;
    token = randomBytes(32).toString("base64url");
  });
  server.on("close", () => logins.close());
  return server;
}
