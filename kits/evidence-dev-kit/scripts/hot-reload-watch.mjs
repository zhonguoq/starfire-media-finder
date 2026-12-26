#!/usr/bin/env node
import { chmodSync, mkdirSync, realpathSync, renameSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import { prepareHotReloadSandbox } from "./hot-reload-sandbox.mjs";

/**
 * Starts incremental esbuild watch + real-file dev sandbox sync driven by dev-hot-reload.json.
 * Resolves `esbuild` dynamically from the target repo root so kits/evidence-dev-kit never needs node_modules.
 */
export async function startHotReloadWatch({ repoRoot = process.cwd(), sandboxRoot, configPath } = {}) {
  const config = loadHotReloadConfig(repoRoot, configPath);
  const sandbox = prepareHotReloadSandbox({ repoRoot: config.repoRoot, sandboxRoot, configPath });

  const targetStates = {};
  for (const t of config.esbuildTargets) {
    targetStates[t.label] = { ok: true, error: "" };
    mkdirSync(dirname(t.outfileAbs), { recursive: true });
  }

  let buildId = 0;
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

  const contexts = [];
  const ignoredOutfiles = new Set(config.esbuildTargets.map((t) => resolve(t.outfileAbs)));

  if (config.esbuildTargets.length > 0) {
    const repoRequire = createRequire(resolve(config.repoRoot, "package.json"));
    const { context } = repoRequire("esbuild");

    const commonOptions = {
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      sourcemap: false,
      minify: false,
      banner: {
        js: [
          "import { createRequire as __devCreateRequire } from 'node:module';",
          "const require = __devCreateRequire(import.meta.url);"
        ].join("\n")
      }
    };

    for (const target of config.esbuildTargets) {
      let startMs = Date.now();
      const ctx = await context({
        ...commonOptions,
        entryPoints: [target.entryAbs],
        outfile: target.outfileAbs,
        plugins: [
          {
            name: `dev-hot-reload-reporter-${target.label}`,
            setup(build) {
              build.onStart(() => {
                startMs = Date.now();
              });
              build.onEnd((result) => {
                const elapsed = Date.now() - startMs;
                if (result.errors.length > 0) {
                  const formatted = result.errors
                    .map((e) => {
                      const loc = e.location
                        ? `${e.location.file}:${e.location.line}:${e.location.column}`
                        : "";
                      return `${loc ? `${loc}: ` : ""}${e.text}`;
                    })
                    .join("\n");
                  targetStates[target.label] = { ok: false, error: formatted };
                  writeBuildStatusAtomic(target.label);
                  console.error(
                    `\n❌ [${config.pluginName}-dev] ${target.label} build failed (${elapsed}ms):\n${formatted}\n`
                  );
                  return;
                }

                try {
                  chmodSync(target.outfileAbs, 0o755);
                } catch {
                  // Ignore chmod failures on non-POSIX filesystems
                }

                buildId += 1;
                targetStates[target.label] = { ok: true, error: "" };
                writeBuildStatusAtomic(target.label);
                console.log(
                  `⚡ [${config.pluginName}-dev] Rebuilt ${target.label} (#${buildId}) in ${elapsed}ms — running agy CLI hot-reloads automatically (no restart needed)`
                );
              });
            }
          }
        ]
      });
      contexts.push(ctx);
    }

    await Promise.all(contexts.map((ctx) => ctx.watch()));
  }

  const assetWatchers = [];
  let assetSyncTimer = null;
  function scheduleAssetSync(changedLabel) {
    if (assetSyncTimer) clearTimeout(assetSyncTimer);
    assetSyncTimer = setTimeout(() => {
      assetSyncTimer = null;
      try {
        prepareHotReloadSandbox({
          repoRoot: config.repoRoot,
          sandboxRoot: sandbox.sandboxRoot,
          configPath
        });
        console.log(
          `🔄 [${config.pluginName}-dev] Synced ${changedLabel} -> dev sandbox (real files updated; active on next hook/skill call)`
        );
      } catch (err) {
        console.error(`[${config.pluginName}-dev] Failed to sync ${changedLabel}: ${err.message}`);
      }
    }, 60);
  }

  for (const rel of config.watchAssetDirs) {
    try {
      const dir = resolve(config.pluginDirAbs, rel);
      const w = watch(dir, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        const changedAbs = resolve(dir, name);
        if (ignoredOutfiles.has(changedAbs)) return;
        scheduleAssetSync(rel === "." ? name : `${rel}/${name}`);
      });
      w.on("error", () => {});
      assetWatchers.push(w);
    } catch {
      // Optional watch directory
    }
  }

  console.log("");
  console.log("========================================================================");
  console.log(` ${config.pluginName} Zero-Restart Developer Mode Active`);
  console.log("========================================================================");
  console.log(` Dev Sandbox Workspace : ${sandbox.consumerWorkspace}`);
  console.log(` Build Status File     : ${sandbox.statusFile}`);
  console.log("");
  console.log(" 👉 Open a NEW terminal and launch agy (stays running, zero restarts):");
  console.log("    npm run dev:agy");
  console.log(`    # or: cd ${sandbox.consumerWorkspace} && agy`);
  console.log("========================================================================");
  console.log("Watching for changes... Press Ctrl+C to stop.\n");

  const shutdown = async () => {
    if (assetSyncTimer) clearTimeout(assetSyncTimer);
    for (const w of assetWatchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    await Promise.all(contexts.map((ctx) => ctx.dispose()));
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  return { config, sandbox, shutdown };
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const argv = process.argv.slice(2);
  const readFlag = (flag) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  await startHotReloadWatch({
    repoRoot: readFlag("--repo") || process.cwd(),
    configPath: readFlag("--config"),
    sandboxRoot: readFlag("--sandbox-dir")
  });
}
