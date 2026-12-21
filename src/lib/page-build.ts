// 配置页资源：优先使用 page/editor/ 下的预构建产物（NPM/Artifact 安装）；
// 没有预构建时从 src/page 源码构建：编辑器 Vue 应用用 Bun.build，Node 宿主回退 esbuild；
// classic 脚本直接读取 src/page 源文件去类型。
import { readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";

export type ClassicPageScript = "logic" | "checkin-cron" | "service-bridge";

const sourceRoot = new URL("../page/", import.meta.url);
const prebuiltRoot = new URL("../../page/editor/", import.meta.url);
const editorEntry = fileURLToPath(new URL("editor/main.ts", sourceRoot));
const define = { "process.env.NODE_ENV": '"production"' };

let editorScriptCache: Promise<string> | undefined;
const classicScriptCache: Partial<Record<ClassicPageScript, Promise<string>>> = {};
let bunTranspiler: { transformSync(source: string): string } | undefined;

async function readPrebuilt(name: string): Promise<string | undefined> {
  try {
    return await readFile(new URL(name, prebuiltRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function buildEditorScript(): Promise<string> {
  const buildBun = globalThis.Bun?.build;
  if (buildBun) {
    const result = await buildBun({
      entrypoints: [editorEntry],
      target: "browser",
      format: "esm",
      minify: true,
      define,
      write: false,
    });
    const output = result.outputs[0];
    if (!result.success || !output) throw new Error("配置页构建失败");
    return await output.text();
  }
  // esbuild 只在 Node 回退路径加载，避免 Bun 宿主或未请求页面时承担模块开销。
  const { build: esbuildBuild } = await import("esbuild");
  const result = await esbuildBuild({
    entryPoints: [editorEntry],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    define,
    write: false,
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0];
  if (!output) throw new Error("配置页构建失败");
  return output.text;
}

function stripTypes(source: string): string {
  const Transpiler = globalThis.Bun?.Transpiler;
  if (Transpiler) {
    bunTranspiler ??= new Transpiler({ loader: "ts", target: "browser" });
    return bunTranspiler.transformSync(source);
  }
  return nodeModule.stripTypeScriptTypes(source);
}

export async function buildClassicScript(name: ClassicPageScript): Promise<string> {
  return stripTypes(await readFile(new URL(`${name}.ts`, sourceRoot), "utf8"));
}

export function editorScript(): Promise<string> {
  if (!editorScriptCache) {
    const loading = (async () => (await readPrebuilt("app.js")) ?? buildEditorScript())();
    editorScriptCache = loading;
    void loading.catch(() => { if (editorScriptCache === loading) editorScriptCache = undefined; });
  }
  return editorScriptCache;
}

export function classicScript(name: ClassicPageScript): Promise<string> {
  const cached = classicScriptCache[name];
  if (cached) return cached;
  const loading = (async () => (await readPrebuilt(`${name}.js`)) ?? buildClassicScript(name))();
  classicScriptCache[name] = loading;
  void loading.catch(() => { if (classicScriptCache[name] === loading) delete classicScriptCache[name]; });
  return loading;
}
