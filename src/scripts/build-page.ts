// 生成发布包使用的配置页预构建产物到 page/editor/，并写入源哈希清单 manifest.json。
// 用法：pnpm run build:page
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
console.log(`已生成配置页预构建产物：${outDir}`);
