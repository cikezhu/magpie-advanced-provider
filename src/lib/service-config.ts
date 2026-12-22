import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory, securePrivateFile } from "./private-files.ts";
import { prepareRuntime, type ProviderOptions, type ProviderRuntime } from "./provider-runtime.ts";
import { writePrivateFile, PrivateWriteError } from "./session-store.ts";
import { serviceDirectory } from "./service-contract.ts";
import { exportProviderOptions } from "./config-export.ts";
import type { TelegramLogins } from "./telegram/login.ts";

export { serviceDirectory };

export class ConfigurationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function importedOptions(value: unknown): ProviderOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigurationError(422, "配置校验失败，请检查配置");
  const { pagePort: _port, ...input } = value as ProviderOptions;
  const options = structuredClone(input);
  const strip = (layer: unknown) => {
    if (layer && typeof layer === "object" && !Array.isArray(layer)) delete (layer as Record<string, unknown>).advancedAutoCheckin;
  };
  strip(options.global);
  for (const layers of [options.templates, options.providers]) {
    if (layers && typeof layers === "object" && !Array.isArray(layers)) for (const layer of Object.values(layers)) strip(layer);
  }
  return options;
}

export async function readOptions(directory: string): Promise<ProviderOptions> {
  const path = join(directory, "options.json");
  try {
    await ensurePrivateDirectory(directory);
    try { await securePrivateFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} }; throw error; }
    const options = importedOptions(JSON.parse(await readFile(path, "utf8")));
    // Preparation is side-effect free; callers receive the layered JSON.
    prepareRuntime(options);
    return options;
  } catch (error) {
    const category = error instanceof SyntaxError ? "JSON 无效" : error instanceof ConfigurationError ? "配置无效"
      : ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") ? "权限错误" : "读取或校验失败";
    throw new Error(`${path}：${category}`);
  }
}

export interface ServiceSnapshot {
  options: ProviderOptions;
  revision: string;
  registrationRevision: string;
  runtime: ProviderRuntime;
}

export interface ServiceState {
  readonly current: ServiceSnapshot;
  save(options: ProviderOptions, revision: string): Promise<{ options: ProviderOptions; revision: string; registrationChanged: boolean }>;
  exportOptions(): Promise<{ options: ProviderOptions; revision: string; warnings: string[] }>;
  activate(): void;
  close(): Promise<void>;
}

export async function createServiceState(directory: string, logins: TelegramLogins): Promise<ServiceState> {
  const options = await readOptions(directory);
  const makeRuntime = (value: ProviderOptions) => prepareRuntime(value, { requestHistoryFile: join(directory, "request-history", "requests.sqlite") });
  let current: ServiceSnapshot = { options, revision: randomUUID(), registrationRevision: randomUUID(), runtime: makeRuntime(options) };
  let pending = Promise.resolve();
  let closing = false, activated = false;
  const retired = new Set<Promise<void>>();
  logins.configure(options.global?.telegramAccounts);
  return {
    get current() { return current; },
    async exportOptions() {
      const snapshot = { options: structuredClone(current.options), revision: current.revision };
      const exported = await exportProviderOptions(snapshot.options);
      return { ...exported, revision: snapshot.revision };
    },
    activate() { activated = true; current.runtime.activate(); },
    save(input, revision) {
      const operation = pending.then(async () => {
        if (closing) throw new ConfigurationError(503, "服务正在停止");
        if (revision !== current.revision) throw new ConfigurationError(409, "配置已被修改，请复制草稿后刷新页面");
        let options: ProviderOptions, runtime: ProviderRuntime;
        try { options = importedOptions(input); runtime = makeRuntime(options); }
        catch { throw new ConfigurationError(422, "配置校验失败，请检查配置"); }
        try {
          await writePrivateFile(join(directory, "options.json"), JSON.stringify(options, null, 2) + "\n");
        } catch (error) {
          if (!(error instanceof PrivateWriteError && error.committed)) {
            await runtime.retire();
            throw new ConfigurationError(500, "私有配置保存失败");
          }
          console.warn("[advanced-provider] 配置已提交，目录同步失败");
        }
        const old = current.runtime;
        const registrationChanged = old.registrationShape !== runtime.registrationShape;
        current = { options, revision: randomUUID(), registrationRevision: registrationChanged ? randomUUID() : current.registrationRevision, runtime };
        logins.configure(options.global?.telegramAccounts);
        const retiring = old.retire();
        retired.add(retiring);
        retiring.finally(() => retired.delete(retiring)).catch(() => {});
        if (activated) runtime.activate();
        return { options: structuredClone(options), revision: current.revision, registrationChanged };
      });
      pending = operation.then(() => {}, () => {});
      return operation;
    },
    async close() {
      closing = true;
      await pending;
      logins.close();
      await Promise.all([current.runtime.retire(), ...retired]);
    },
  };
}
