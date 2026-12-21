// 发布打包前从 package.json 移除仅用于运行时构建配置页的依赖声明：
// 发布包内置 page/editor/ 预构建产物，安装后不需要这些依赖。
// 用法：pnpm run strip:page-build-deps（随后 npm pack --ignore-scripts）
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { stripPageBuildDependencies } from "../lib/page-build.ts";

const packagePath = fileURLToPath(new URL("../../package.json", import.meta.url));
const manifest = JSON.parse(await readFile(packagePath, "utf8")) as { dependencies?: Record<string, string> };
stripPageBuildDependencies(manifest);
await writeFile(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
