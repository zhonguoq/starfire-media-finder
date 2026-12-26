#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareHotReloadSandbox } from "../kits/evidence-dev-kit/scripts/hot-reload-sandbox.mjs";

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DEV_SANDBOX_ROOT = join(realpathSync(tmpdir()), "starfire-dev-sandbox");

export function prepareDevSandbox({
  repoRoot = DEFAULT_REPO_ROOT,
  sandboxRoot = DEFAULT_DEV_SANDBOX_ROOT
} = {}) {
  return prepareHotReloadSandbox({ repoRoot, sandboxRoot });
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
  const customDirIdx = process.argv.indexOf("--sandbox-dir");
  const sandboxRoot =
    customDirIdx !== -1 && process.argv[customDirIdx + 1]
      ? process.argv[customDirIdx + 1]
      : DEFAULT_DEV_SANDBOX_ROOT;
  const info = prepareDevSandbox({ sandboxRoot });
  console.log(JSON.stringify(info, null, 2));
}
