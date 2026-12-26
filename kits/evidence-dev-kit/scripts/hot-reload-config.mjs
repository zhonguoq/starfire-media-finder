#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_CONFIG_FILENAME = "dev-hot-reload.json";

function resolveNearestRealpath(targetPath) {
  let cursor = resolve(targetPath);
  const tail = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length > 0 ? resolve(realBase, ...tail) : realBase;
}

function assertInsideRoot(absRoot, targetPath, label) {
  const resolved = resolve(absRoot, targetPath);
  const rel = relative(absRoot, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Invalid hot-reload config: "${label}" (${targetPath}) escapes repo root (${absRoot})`);
  }
  const realTarget = resolveNearestRealpath(resolved);
  const realRel = relative(absRoot, realTarget);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error(
      `Invalid hot-reload config: "${label}" (${targetPath}) resolves via symlink outside repo root (${absRoot})`
    );
  }
  return resolved;
}

function isSafeName(name) {
  return typeof name === "string" && /^[a-zA-Z0-9._-]+$/.test(name) && name !== "." && name !== "..";
}

/**
 * Loads and validates `<repoRoot>/dev-hot-reload.json` (or an explicit configPath).
 * Rejects any relative path that traverses outside `repoRoot`.
 */
export function loadHotReloadConfig(repoRoot, configPath) {
  const absRepoRoot = realpathSync(resolve(repoRoot));
  const resolvedConfigPath = configPath
    ? assertInsideRoot(absRepoRoot, configPath, "configPath")
    : resolve(absRepoRoot, DEFAULT_CONFIG_FILENAME);

  if (!existsSync(resolvedConfigPath)) {
    throw new Error(
      `Hot-reload config not found at ${resolvedConfigPath}. Create dev-hot-reload.json or run bootstrap-dev-repo.mjs.`
    );
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(resolvedConfigPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse hot-reload config ${resolvedConfigPath}: ${err.message}`);
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid hot-reload config ${resolvedConfigPath}: expected JSON object`);
  }

  if (!isSafeName(raw.pluginName)) {
    throw new Error(
      `Invalid hot-reload config: "pluginName" must be a non-empty alphanumeric/._- identifier`
    );
  }
  if (typeof raw.pluginDir !== "string" || !raw.pluginDir.trim()) {
    throw new Error(`Invalid hot-reload config: "pluginDir" is required`);
  }
  if (typeof raw.mcpTargetScript !== "string" || !raw.mcpTargetScript.trim()) {
    throw new Error(`Invalid hot-reload config: "mcpTargetScript" is required`);
  }

  const pluginDirAbs = assertInsideRoot(absRepoRoot, raw.pluginDir.trim(), "pluginDir");
  if (pluginDirAbs === absRepoRoot || resolveNearestRealpath(pluginDirAbs) === absRepoRoot) {
    throw new Error(`Invalid hot-reload config: "pluginDir" must be a dedicated subdirectory, not repo root`);
  }
  const mcpTargetAbs = assertInsideRoot(
    pluginDirAbs,
    raw.mcpTargetScript.trim(),
    "mcpTargetScript"
  );

  const sandboxName = raw.sandboxName?.trim() || `${raw.pluginName}-dev-sandbox`;
  if (!isSafeName(sandboxName)) {
    throw new Error(`Invalid hot-reload config: "sandboxName" must not contain path separators`);
  }

  const mcpServerKey =
    typeof raw.mcpServerKey === "string" && raw.mcpServerKey.trim()
      ? raw.mcpServerKey.trim()
      : "api";
  if (
    mcpServerKey === "__proto__" ||
    mcpServerKey === "constructor" ||
    mcpServerKey === "prototype"
  ) {
    throw new Error(`Invalid hot-reload config: disallowed "mcpServerKey" value "${mcpServerKey}"`);
  }

  const sandboxEnvVar =
    typeof raw.sandboxEnvVar === "string" && raw.sandboxEnvVar.trim()
      ? raw.sandboxEnvVar.trim()
      : "DEV_HOT_RELOAD_SANDBOX";

  const dataDirEnvVar =
    typeof raw.dataDirEnvVar === "string" && raw.dataDirEnvVar.trim()
      ? raw.dataDirEnvVar.trim()
      : "PLUGIN_DATA";

  const buildCommand =
    typeof raw.buildCommand === "string" && raw.buildCommand.trim()
      ? assertInsideRoot(absRepoRoot, raw.buildCommand.trim(), "buildCommand")
      : undefined;

  const esbuildTargets = Array.isArray(raw.esbuildTargets)
    ? raw.esbuildTargets.map((t, idx) => {
        if (!t || typeof t !== "object" || typeof t.entry !== "string" || typeof t.outfile !== "string") {
          throw new Error(`Invalid hot-reload config: esbuildTargets[${idx}] requires string "entry" and "outfile"`);
        }
        const entryAbs = assertInsideRoot(absRepoRoot, t.entry.trim(), `esbuildTargets[${idx}].entry`);
        const outfileAbs = assertInsideRoot(absRepoRoot, t.outfile.trim(), `esbuildTargets[${idx}].outfile`);
        const label =
          typeof t.label === "string" && t.label.trim()
            ? t.label.trim()
            : outfileAbs.split(/[\\/]/).pop() || `target-${idx}`;
        return {
          label,
          entry: t.entry.trim(),
          outfile: t.outfile.trim(),
          entryAbs,
          outfileAbs
        };
      })
    : [];

  const watchAssetDirs = Array.isArray(raw.watchAssetDirs)
    ? raw.watchAssetDirs
        .filter((d) => typeof d === "string" && d.trim().length > 0)
        .map((d) => {
          const trimmed = d.trim();
          assertInsideRoot(pluginDirAbs, trimmed, `watchAssetDirs(${trimmed})`);
          return trimmed;
        })
    : [".", "rules", "scripts"];

  const mcpEnv = {};
  if (raw.mcpEnv && typeof raw.mcpEnv === "object" && !Array.isArray(raw.mcpEnv)) {
    for (const [k, v] of Object.entries(raw.mcpEnv)) {
      if (typeof v === "string") {
        mcpEnv[k] = v;
      }
    }
  }

  return {
    repoRoot: absRepoRoot,
    configPath: resolvedConfigPath,
    pluginName: raw.pluginName,
    pluginDir: raw.pluginDir.trim(),
    pluginDirAbs,
    sandboxName,
    sandboxEnvVar,
    mcpServerKey,
    mcpTargetScript: raw.mcpTargetScript.trim(),
    mcpTargetAbs,
    buildCommand,
    esbuildTargets,
    watchAssetDirs,
    mcpEnv,
    dataDirEnvVar
  };
}
