import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildEditorScript, pageBuildDependencies, stripPageBuildDependencies } from "../lib/page-build.ts";

test("package.json declares page build dependencies for source installs", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies?: Record<string, string> };
  for (const name of pageBuildDependencies) assert.ok(manifest.dependencies?.[name], `dependencies 缺少 ${name}`);
});

test("editor bundle is a classic script without module syntax", async () => {
  const script = await buildEditorScript();
  assert.ok(script.length > 0);
  assert.doesNotThrow(() => new Function(script));
});

test("release packing strips page build dependencies and keeps runtime dependencies", () => {
  const manifest: { dependencies?: Record<string, string> } = {
    dependencies: { qrcode: "1.5.4", vue: "^3.5.48", "vue-echarts": "^8.4.0", echarts: "^6.1.0", esbuild: "^0.28.2" },
  };
  stripPageBuildDependencies(manifest);
  assert.deepEqual(manifest.dependencies, { qrcode: "1.5.4" });
  const buildOnly: { dependencies?: Record<string, string> } = { dependencies: { vue: "^3.5.48" } };
  stripPageBuildDependencies(buildOnly);
  assert.equal(buildOnly.dependencies, undefined);
});
