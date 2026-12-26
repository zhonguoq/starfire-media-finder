#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DEV_SANDBOX_ROOT, prepareDevSandbox } from "./dev-sandbox.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundledMcp = resolve(ROOT, "plugins/starfire-media-finder/scripts/mcp-server.mjs");

if (!existsSync(bundledMcp)) {
  console.log("[dev:agy] Initial plugin bundle missing; building once...");
  execFileSync(process.execPath, [resolve(ROOT, "scripts/build-plugin.mjs")], {
    cwd: ROOT,
    stdio: "inherit"
  });
}

const sandbox = prepareDevSandbox({
  repoRoot: ROOT,
  sandboxRoot: process.env.STARFIRE_DEV_SANDBOX || DEFAULT_DEV_SANDBOX_ROOT
});

const extraArgs = process.argv.slice(2);
console.log(`[dev:agy] Launching agy in isolated hot-reload workspace: ${sandbox.consumerWorkspace}`);
console.log(`[dev:agy] Tip: Keep \`npm run dev\` running in another terminal for zero-restart edits.\n`);

const child = spawn("agy", extraArgs, {
  cwd: sandbox.consumerWorkspace,
  stdio: "inherit",
  env: process.env
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
