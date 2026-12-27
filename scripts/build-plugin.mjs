#!/usr/bin/env node
import { chmodSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const ROOT = process.cwd();
const PLUGIN_SCRIPTS_DIR = resolve(ROOT, "plugins/starfire-media-finder/scripts");

mkdirSync(PLUGIN_SCRIPTS_DIR, { recursive: true });

const commonOptions = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  minify: false,
  logLevel: "info",
  banner: {
    js: [
      "import { createRequire as __starfireCreateRequire } from 'node:module';",
      "const require = __starfireCreateRequire(import.meta.url);"
    ].join("\n")
  }
};

await build({
  ...commonOptions,
  entryPoints: [resolve(ROOT, "src/index.ts")],
  outfile: resolve(PLUGIN_SCRIPTS_DIR, "mcp-server.mjs")
});

await build({
  ...commonOptions,
  entryPoints: [resolve(ROOT, "src/cli/secrets.ts")],
  outfile: resolve(PLUGIN_SCRIPTS_DIR, "secrets-cli.mjs")
});

await build({
  ...commonOptions,
  entryPoints: [resolve(ROOT, "src/cli/pansou.ts")],
  outfile: resolve(PLUGIN_SCRIPTS_DIR, "pansou-cli.mjs")
});

chmodSync(resolve(PLUGIN_SCRIPTS_DIR, "mcp-server.mjs"), 0o755);
chmodSync(resolve(PLUGIN_SCRIPTS_DIR, "secrets-cli.mjs"), 0o755);
chmodSync(resolve(PLUGIN_SCRIPTS_DIR, "pansou-cli.mjs"), 0o755);

console.log("[build-plugin] Bundled self-contained scripts into", PLUGIN_SCRIPTS_DIR);
