// 生成发布包使用的配置页预构建产物到 page/editor/。
// 用法：npm run build:page
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClassicScript, buildEditorScript, type ClassicPageScript } from "../lib/page-build.ts";

const outDir = fileURLToPath(new URL("../../page/editor", import.meta.url));
const classicScripts: ClassicPageScript[] = ["logic", "checkin-cron", "service-bridge"];

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "app.js"), await buildEditorScript());
for (const name of classicScripts) {
  await writeFile(join(outDir, `${name}.js`), await buildClassicScript(name));
}
console.log(`已生成配置页预构建产物：${outDir}`);
