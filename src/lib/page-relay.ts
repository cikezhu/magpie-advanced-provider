import { once } from "node:events";
import { createServer, request as httpRequest, type OutgoingHttpHeaders, type Server } from "node:http";
import { pageAssets } from "./service-contract.ts";

const relays = new Map<number, Promise<Server>>();

// Magpie allocates its page.service.option port on every host load. Keep that
// disposable page relay separate from the user's stable service pagePort.
export async function ensurePageRelay(port: number, origin: string): Promise<Server | undefined> {
  if (new URL(origin).port === String(port)) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("页面代理端口无效");
  let pending = relays.get(port);
  if (!pending) {
    pending = (async () => {
      const host = `127.0.0.1:${port}`, relayOrigin = `http://${host}`;
      const upstream = new URL(origin);
      const server = createServer((req, res) => {
        const path = (req.url ?? "/").split("?", 1)[0];
        if (req.headers.host !== host || !(path === "/" || Object.hasOwn(pageAssets, path) || path.startsWith("/api/"))) {
          res.writeHead(403, { "cache-control": "no-store" });
          res.end();
          return;
        }
        const headers: OutgoingHttpHeaders = { ...req.headers, host: upstream.host };
        delete headers["x-service-token"];
        delete headers["x-service-registration"];
        if (headers.origin === relayOrigin) headers.origin = upstream.origin;
        const outgoing = httpRequest({ hostname: "127.0.0.1", port: upstream.port, path: req.url, method: req.method, headers }, response => {
          res.writeHead(response.statusCode!, response.headers);
          response.once("error", () => res.destroy());
          response.pipe(res);
        });
        outgoing.once("error", () => {
          if (res.headersSent) res.destroy();
          else { res.writeHead(502, { "cache-control": "no-store" }); res.end("配置服务不可用，请重新加载插件"); }
        });
        req.once("aborted", () => outgoing.destroy());
        res.once("close", () => { if (!res.writableFinished) outgoing.destroy(); });
        req.pipe(outgoing);
      });
      const ready = once(server, "listening");
      server.listen(port, "127.0.0.1");
      await ready;
      server.unref();
      server.once("close", () => relays.delete(port));
      return server;
    })();
    relays.set(port, pending);
    const current = pending;
    void pending.catch(() => { if (relays.get(port) === current) relays.delete(port); });
  }
  return pending;
}
