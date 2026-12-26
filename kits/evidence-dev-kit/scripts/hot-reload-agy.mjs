#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import { prepareHotReloadSandbox } from "./hot-reload-sandbox.mjs";

export function launchHotReloadAgy({
  repoRoot = process.cwd(),
  sandboxRoot,
  configPath,
  agyArgs = []
} = {}) {
  const config = loadHotReloadConfig(repoRoot, configPath);

  if (!existsSync(config.mcpTargetAbs) && config.buildCommand && existsSync(config.buildCommand)) {
    console.log(`[dev:agy] Initial plugin bundle missing; building via ${config.buildCommand}...`);
    execFileSync(process.execPath, [config.buildCommand], {
      cwd: config.repoRoot,
      stdio: "inherit"
    });
  }

  const sandbox = prepareHotReloadSandbox({ repoRoot: config.repoRoot, sandboxRoot, configPath });

  console.log(
    `[dev:agy] Launching agy in isolated hot-reload workspace: ${sandbox.consumerWorkspace}`
  );
  console.log(`[dev:agy] Tip: Keep \`npm run dev\` running in another terminal for zero-restart edits.\n`);

  const child = spawn("agy", agyArgs, {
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

  return { config, sandbox, child };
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
  let repoRoot = process.cwd();
  let configPath;
  let sandboxRoot;
  const agyArgs = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo" && argv[i + 1]) {
      repoRoot = argv[++i];
    } else if (argv[i] === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (argv[i] === "--sandbox-dir" && argv[i + 1]) {
      sandboxRoot = argv[++i];
    } else {
      agyArgs.push(argv[i]);
    }
  }
  launchHotReloadAgy({ repoRoot, sandboxRoot, configPath, agyArgs });
}
