#!/usr/bin/env node
import { chmodSync, mkdirSync, renameSync, watch, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { context } from "esbuild";
import { DEFAULT_DEV_SANDBOX_ROOT, prepareDevSandbox } from "./dev-sandbox.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = resolve(ROOT, "plugins/starfire-media-finder");
const PLUGIN_SCRIPTS_DIR = resolve(PLUGIN_DIR, "scripts");

mkdirSync(PLUGIN_SCRIPTS_DIR, { recursive: true });

const sandbox = prepareDevSandbox({
  repoRoot: ROOT,
  sandboxRoot: process.env.STARFIRE_DEV_SANDBOX || DEFAULT_DEV_SANDBOX_ROOT
});

let buildId = 0;
const targetStates = {
  "mcp-server.mjs": { ok: true, error: "" },
  "secrets-cli.mjs": { ok: true, error: "" }
};

function writeBuildStatusAtomic(lastTarget) {
  const errors = Object.entries(targetStates)
    .filter(([, state]) => !state.ok && state.error)
    .map(([name, state]) => `[${name}]\n${state.error}`);

  const payload = {
    ok: Object.values(targetStates).every((state) => state.ok),
    buildId,
    builtAt: new Date().toISOString(),
    target: lastTarget,
    error: errors.join("\n\n"),
    targets: targetStates
  };

  const tmpPath = `${sandbox.statusFile}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, sandbox.statusFile);
}

function createRebuildReporterPlugin(label, outFile) {
  let startMs = Date.now();
  return {
    name: `starfire-dev-reporter-${label}`,
    setup(build) {
      build.onStart(() => {
        startMs = Date.now();
      });
      build.onEnd((result) => {
        const elapsed = Date.now() - startMs;
        if (result.errors.length > 0) {
          const formatted = result.errors
            .map((e) => {
              const loc = e.location ? `${e.location.file}:${e.location.line}:${e.location.column}` : "";
              return `${loc ? `${loc}: ` : ""}${e.text}`;
            })
            .join("\n");
          targetStates[label] = { ok: false, error: formatted };
          writeBuildStatusAtomic(label);
          console.error(`\n❌ [starfire-dev] ${label} build failed (${elapsed}ms):\n${formatted}\n`);
          return;
        }

        try {
          chmodSync(outFile, 0o755);
        } catch {
          // Ignore chmod failures on non-POSIX filesystems
        }

        buildId += 1;
        targetStates[label] = { ok: true, error: "" };
        writeBuildStatusAtomic(label);
        console.log(
          `⚡ [starfire-dev] Rebuilt ${label} (#${buildId}) in ${elapsed}ms — running agy CLI hot-reloads automatically (no restart needed)`
        );
      });
    }
  };
}

const commonOptions = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  minify: false,
  banner: {
    js: [
      "import { createRequire as __starfireCreateRequire } from 'node:module';",
      "const require = __starfireCreateRequire(import.meta.url);"
    ].join("\n")
  }
};

const mcpOutfile = resolve(PLUGIN_SCRIPTS_DIR, "mcp-server.mjs");
const cliOutfile = resolve(PLUGIN_SCRIPTS_DIR, "secrets-cli.mjs");

const mcpCtx = await context({
  ...commonOptions,
  entryPoints: [resolve(ROOT, "src/index.ts")],
  outfile: mcpOutfile,
  plugins: [createRebuildReporterPlugin("mcp-server.mjs", mcpOutfile)]
});

const cliCtx = await context({
  ...commonOptions,
  entryPoints: [resolve(ROOT, "src/cli/secrets.ts")],
  outfile: cliOutfile,
  plugins: [createRebuildReporterPlugin("secrets-cli.mjs", cliOutfile)]
});

await Promise.all([mcpCtx.watch(), cliCtx.watch()]);

const assetWatchers = [];
let assetSyncTimer = null;
function scheduleAssetSync(changedLabel) {
  if (assetSyncTimer) clearTimeout(assetSyncTimer);
  assetSyncTimer = setTimeout(() => {
    assetSyncTimer = null;
    try {
      prepareDevSandbox({
        repoRoot: ROOT,
        sandboxRoot: sandbox.sandboxRoot
      });
      console.log(
        `🔄 [starfire-dev] Synced ${changedLabel} -> dev sandbox (real files updated; active on next hook/skill call)`
      );
    } catch (err) {
      console.error(`[starfire-dev] Failed to sync ${changedLabel}: ${err.message}`);
    }
  }, 60);
}

for (const rel of [".", "skills/media-find", "rules", "scripts"]) {
  try {
    const dir = resolve(PLUGIN_DIR, rel);
    const w = watch(dir, (_event, filename) => {
      if (!filename || filename === "mcp-server.mjs") return;
      scheduleAssetSync(rel === "." ? String(filename) : `${rel}/${filename}`);
    });
    w.on("error", () => {});
    assetWatchers.push(w);
  } catch {
    // Optional
  }
}

console.log("");
console.log("========================================================================");
console.log(" Starfire Zero-Restart Developer Mode Active");
console.log("========================================================================");
console.log(` Dev Sandbox Workspace : ${sandbox.consumerWorkspace}`);
console.log(` Build Status File     : ${sandbox.statusFile}`);
console.log("");
console.log(" 👉 Open a NEW terminal and launch agy (stays running, zero restarts):");
console.log("    npm run dev:agy");
console.log(`    # or: cd ${sandbox.consumerWorkspace} && agy`);
console.log("");
console.log(" 👉 Or run instant sub-second tool tests (no LLM latency):");
console.log('    npm run dev:try -- search "沙丘2 2024 4K 双语"');
console.log("    npm run dev:try -- status");
console.log("========================================================================");
console.log("Watching for changes... Press Ctrl+C to stop.\n");

async function shutdown() {
  if (assetSyncTimer) clearTimeout(assetSyncTimer);
  for (const w of assetWatchers) {
    try {
      w.close();
    } catch {
      // Ignore
    }
  }
  await Promise.all([mcpCtx.dispose(), cliCtx.dispose()]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
