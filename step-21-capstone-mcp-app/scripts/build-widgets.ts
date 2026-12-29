// Builds every widget in widgets/ into ONE self-contained HTML file each, in
// widgets/dist/<name>.html, with its JavaScript and CSS inlined.
//
//   npm run build:widgets
//
// Why one file: the host shows a widget in a sandboxed iframe whose security policy
// blocks scripts and styles from anywhere else, so nothing may be loaded from a
// URL. The Worker imports these files as text (src/widgets.ts) and serves them as
// ui:// resources. `dev`, `test` and `deploy` run this first.

import { readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const WIDGETS_DIR = path.join(import.meta.dirname, "..", "widgets");
const OUT_DIR = path.join(WIDGETS_DIR, "dist");
// A widget's HTML goes into the tool result's resource, and hosts cap how much they
// accept. Well under that, so a widget that grows by accident fails the build.
const MAX_BYTES = 600_000;

// Every folder with an index.html is a widget; "shared" holds code they all use.
const names: string[] = [];
for (const entry of await readdir(WIDGETS_DIR, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name === "dist" || entry.name === "shared") continue;
  const hasPage = await stat(path.join(WIDGETS_DIR, entry.name, "index.html")).then(() => true, () => false);
  if (hasPage) names.push(entry.name);
}

await rm(OUT_DIR, { recursive: true, force: true });

for (const name of names.sort()) {
  const root = path.join(WIDGETS_DIR, name);
  const outDir = path.join(OUT_DIR, name);
  await build({
    root,
    configFile: false, // not the Worker's vite.config.ts: this is browser code
    logLevel: "warn",
    plugins: [viteSingleFile()],
    oxc: { jsx: { runtime: "automatic" } },
    build: { outDir, emptyOutDir: true, assetsInlineLimit: Number.MAX_SAFE_INTEGER },
  });
  const file = path.join(OUT_DIR, `${name}.html`);
  await rename(path.join(outDir, "index.html"), file);
  await rm(outDir, { recursive: true, force: true });
  const { size } = await stat(file);
  if (size > MAX_BYTES) throw new Error(`${name}.html is ${size} bytes, over the ${MAX_BYTES}-byte budget. Make the widget smaller.`);
  console.log(`widgets/dist/${name}.html  ${(size / 1024).toFixed(0)} KB`);
}
