import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CheckinPreset } from "./sdk.ts";
import type { PresetMetadata } from "./types.ts";

const presetId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function checkObject(value: unknown, path: string, fields: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`${path}.${key} 是未知字段`);
  }
}

function checkText(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 必须是非空字符串`);
}

function checkMetadata(data: unknown, file: string): asserts data is PresetMetadata {
  checkObject(data, file, ["id", "name", "description", "order", "default", "credential", "ui", "telegram", "baseURLs"]);
  checkText(data.id, `${file}.id`);
  if (!presetId.test(data.id)) throw new Error(`${file}.id 格式无效：${data.id}`);
  checkText(data.name, `${file}.name`);
  checkText(data.description, `${file}.description`);
  if (!Number.isSafeInteger(data.order)) throw new Error(`${file}.order 必须是安全整数`);
  if (data.default !== undefined && typeof data.default !== "boolean") throw new Error(`${file}.default 必须是布尔值`);

  if (data.telegram !== undefined && typeof data.telegram !== "boolean") throw new Error(`${file}.telegram 必须是布尔值`);
  if (data.baseURLs !== undefined) {
    if (!Array.isArray(data.baseURLs) || !data.baseURLs.length) throw new Error(`${file}.baseURLs 必须是非空数组`);
    data.baseURLs = data.baseURLs.map(base => {
      checkText(base, `${file}.baseURLs`);
      const url = URL.parse(base);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error(`${file}.baseURLs 地址无效`);
      return url.href.replace(/\/+$/, "");
    });
  }
  const { credential, ui } = data;
  checkObject(credential, `${file}.credential`, ["mode", "label", "placeholder", "hint", "scope", "validateLogin"]);
  if (credential.scope !== undefined && credential.scope !== "account" && credential.scope !== "key") throw new Error(`${file}.credential.scope 必须是 account 或 key`);
  if (credential.validateLogin !== undefined && (credential.mode !== "login" || typeof credential.validateLogin !== "boolean")) throw new Error(`${file}.credential.validateLogin 仅用于 login 模式，必须是布尔值`);
  if (credential.mode !== "token" && credential.mode !== "login") throw new Error(`${file}.credential.mode 必须是 token 或 login`);
  checkText(credential.label, `${file}.credential.label`);
  if (credential.placeholder !== undefined) checkText(credential.placeholder, `${file}.credential.placeholder`);
  if (credential.hint !== undefined) checkText(credential.hint, `${file}.credential.hint`);
  checkObject(ui, `${file}.ui`, ["hint"]);
  checkText(ui.hint, `${file}.ui.hint`);
}

interface RegisteredPreset {
  metadata: PresetMetadata;
  load(): Promise<CheckinPreset>;
}

function readPreset(directory: string, name: string): RegisteredPreset {
  const file = join(directory, name, "preset.json");
  const text = readFileSync(file, "utf8");
  let metadata: unknown;
  try { metadata = JSON.parse(text); }
  catch { throw new Error(`${file} 不是有效的 JSON`); }
  checkMetadata(metadata, file);
  if (metadata.id !== name) throw new Error(`预设 id 与目录名 ${name} 不一致`);
  const entry = join(directory, name, "index.ts");
  if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error(`缺少预设入口：${entry}`);
  return { metadata, async load() {
    // The installed preset directory determines the module at runtime.
    const { default: preset } = await import(pathToFileURL(entry).href);
    if (typeof preset?.run !== "function") throw new Error(`预设 ${name} 缺少 run 方法`);
    return preset;
  } };
}

// Discover trusted local packages once per host. Never resolve a path from a configured ID.
export function discoverPresets(directory: string): ReadonlyMap<string, RegisteredPreset> {
  const entries: RegisteredPreset[] = [];
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return new Map();
  for (const dir of readdirSync(directory, { withFileTypes: true })) {
    if (!dir.isDirectory() || !presetId.test(dir.name)) continue;
    try { entries.push(readPreset(directory, dir.name)); }
    catch (error) { console.warn(`跳过签到预设 ${dir.name}：${(error as Error).message}`); }
  }
  entries.sort(({ metadata: a }, { metadata: b }) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return new Map(entries.map(entry => [entry.metadata.id, entry]));
}

export const presets = discoverPresets(fileURLToPath(new URL("../../../presets/", import.meta.url)));
