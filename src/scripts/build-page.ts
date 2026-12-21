// 生成发布包使用的配置页预构建产物到 page/editor/、Tailwind 样式到 page/style.css，并写入源哈希清单 manifest.json。
// 用法：pnpm run build:page
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClassicScript, buildEditorScript, classicPageScripts, pageSourceHash } from "../lib/page-build.ts";

const outDir = fileURLToPath(new URL("../../page/editor", import.meta.url));
const hash = await pageSourceHash();

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "app.js"), await buildEditorScript());
for (const name of classicPageScripts) {
  await writeFile(join(outDir, `${name}.js`), await buildClassicScript(name));
}
await writeFile(join(outDir, "manifest.json"), `${JSON.stringify({ hash }, null, 2)}\n`);

const tailwindCli = fileURLToPath(new URL("./dist/index.mjs", import.meta.resolve("@tailwindcss/cli/package.json")));
const cssInput = fileURLToPath(new URL("../page/editor/styles.css", import.meta.url));
const cssOutput = fileURLToPath(new URL("../../page/style.css", import.meta.url));
const css = spawnSync(process.execPath, [tailwindCli, "-i", cssInput, "-o", cssOutput], { stdio: "inherit" });
if (css.status !== 0) throw new Error("配置页样式构建失败");

console.log(`已生成配置页预构建产物：${outDir} 与 ${cssOutput}`);
