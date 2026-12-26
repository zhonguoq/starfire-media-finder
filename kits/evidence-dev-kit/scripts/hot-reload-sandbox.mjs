#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";

const KIT_SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const PROXY_TEMPLATE_PATH = resolve(KIT_SCRIPTS_DIR, "hot-reload-proxy.mjs");

/**
 * Prepares an isolated zero-restart dev consumer workspace outside the repo
 * using real synced files (zero symlinks) registered via `.agents/plugins.json`.
 * Preserves any non-target `mcpServers` entries present in the plugin's `mcp_config.json`.
 */
export function prepareHotReloadSandbox({ repoRoot = process.cwd(), sandboxRoot, configPath } = {}) {
  const config = loadHotReloadConfig(repoRoot, configPath);
  const effectiveSandboxRoot =
    sandboxRoot ||
    process.env[config.sandboxEnvVar] ||
    join(realpathSync(tmpdir()), config.sandboxName);

  mkdirSync(resolve(effectiveSandboxRoot), { recursive: true });
  const absSandboxRoot = realpathSync(resolve(effectiveSandboxRoot));
  const consumerWorkspace = join(absSandboxRoot, "consumer-workspace");
  const devPluginsContainer = join(consumerWorkspace, "dev-plugins");
  const pluginDir = join(devPluginsContainer, config.pluginName);
  const pluginScriptsDir = join(pluginDir, "scripts");
  const agentsDir = join(consumerWorkspace, ".agents");
  const statusFile = join(absSandboxRoot, ".dev-build-status.json");
  const pluginDataDir = join(absSandboxRoot, "plugin-data");

  mkdirSync(consumerWorkspace, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });

  // Clean up legacy symlink-based .agents/plugins if present from earlier dev runs
  rmSync(join(agentsDir, "plugins"), { recursive: true, force: true });

  // Initialize a genuine git repo so agy stops upward discovery cleanly
  if (!existsSync(join(consumerWorkspace, ".git", "HEAD"))) {
    rmSync(join(consumerWorkspace, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q"], { cwd: consumerWorkspace });
  }

  // Copy real plugin files (zero symlinks) cleanly
  rmSync(pluginDir, { recursive: true, force: true });
  mkdirSync(devPluginsContainer, { recursive: true });
  cpSync(config.pluginDirAbs, pluginDir, { recursive: true, force: true, dereference: true });

  // Copy generalized hot-reload proxy script into plugin scripts/dev-mcp-proxy.mjs
  mkdirSync(pluginScriptsDir, { recursive: true });
  const installedProxyPath = join(pluginScriptsDir, "dev-mcp-proxy.mjs");
  cpSync(PROXY_TEMPLATE_PATH, installedProxyPath, { force: true });
  chmodSync(installedProxyPath, 0o755);

  // Preserve any other mcpServers entries while routing config.mcpServerKey through the proxy
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  let existingMcpConfig = { mcpServers: {} };
  if (existsSync(mcpConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingMcpConfig = {
          ...parsed,
          mcpServers:
            parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
              ? { ...parsed.mcpServers }
              : {}
        };
      }
    } catch {
      existingMcpConfig = { mcpServers: {} };
    }
  }

  const priorServerEnv =
    existingMcpConfig.mcpServers[config.mcpServerKey]?.env &&
    typeof existingMcpConfig.mcpServers[config.mcpServerKey].env === "object" &&
    !Array.isArray(existingMcpConfig.mcpServers[config.mcpServerKey].env)
      ? existingMcpConfig.mcpServers[config.mcpServerKey].env
      : {};

  existingMcpConfig.mcpServers[config.mcpServerKey] = {
    command: "node",
    args: [
      "${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs",
      "--target",
      config.mcpTargetAbs,
      "--status-file",
      statusFile
    ],
    env: {
      ...priorServerEnv,
      ...config.mcpEnv,
      [config.dataDirEnvVar]: pluginDataDir
    }
  };

  writeFileSync(mcpConfigPath, `${JSON.stringify(existingMcpConfig, null, 2)}\n`, "utf8");

  const pluginsJson = {
    entries: [
      {
        path: "dev-plugins",
        include_only: [config.pluginName]
      }
    ]
  };
  writeFileSync(join(agentsDir, "plugins.json"), `${JSON.stringify(pluginsJson, null, 2)}\n`, "utf8");

  if (!existsSync(statusFile)) {
    writeFileSync(
      statusFile,
      `${JSON.stringify({ ok: true, buildId: 0, builtAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8"
    );
  }

  const workspaceReadme = join(consumerWorkspace, "README.md");
  if (!existsSync(workspaceReadme)) {
    writeFileSync(
      workspaceReadme,
      [
        `# ${config.pluginName} Dev Consumer Sandbox`,
        "",
        `This isolated temporary workspace loads \`${config.pluginName}\` in **Zero-Restart Hot-Reload Mode**`,
        "via `.agents/plugins.json` using real synced files (zero symlinks).",
        "Edits made in your development repository rebuild automatically and take effect on your",
        "next prompt or tool call without restarting `agy`.",
        ""
      ].join("\n"),
      "utf8"
    );
  }

  return {
    pluginName: config.pluginName,
    sandboxRoot: absSandboxRoot,
    consumerWorkspace,
    pluginDir,
    statusFile,
    pluginDataDir
  };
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
  const info = prepareHotReloadSandbox({
    repoRoot: readFlag("--repo") || process.cwd(),
    configPath: readFlag("--config"),
    sandboxRoot: readFlag("--sandbox-dir")
  });
  console.log(JSON.stringify(info, null, 2));
}
