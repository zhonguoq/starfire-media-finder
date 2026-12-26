#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const RELEASE_DIR = resolve(ROOT, "dist-release");

mkdirSync(RELEASE_DIR, { recursive: true });

function packPlugin(pluginRelDir) {
  const pluginAbsDir = resolve(ROOT, pluginRelDir);
  const manifest = JSON.parse(readFileSync(resolve(pluginAbsDir, "plugin.json"), "utf8"));
  const zipName = `${manifest.name}-v${manifest.version}.zip`;
  const zipPath = resolve(RELEASE_DIR, zipName);

  rmSync(zipPath, { force: true });

  // Package contents of plugin directory at zip root so `agy plugin validate <zip>` reads plugin.json directly
  execFileSync("zip", ["-rq", zipPath, "."], { cwd: pluginAbsDir });

  // Validate the generated zip with official agy plugin validate --strict
  execFileSync("agy", ["plugin", "validate", zipPath, "--strict"], { stdio: "inherit" });
  console.log(`[pack-plugin] Created and validated ${zipPath}`);
  return zipPath;
}

packPlugin("plugins/starfire-media-finder");
packPlugin("kits/evidence-dev-kit");
