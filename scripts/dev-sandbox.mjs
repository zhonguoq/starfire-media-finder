#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DEV_SANDBOX_ROOT = join(realpathSync(tmpdir()), "starfire-dev-sandbox");

/**
 * Prepares an isolated dev consumer workspace outside the development repository.
 *
 * Uses **real files (zero symlinks)** registered via `.agents/plugins.json` — the exact
 * discovery layout proven in Antigravity CLI (`agy`) — because Go's `filepath.WalkDir`
 * does not descend into symlinked plugin directories or treat symlinked manifests as
 * regular files.
 *
 * - Copies `plugins/starfire-media-finder/` into `consumer-workspace/dev-plugins/starfire-media-finder/`
 *   and copies `scripts/dev-mcp-proxy.mjs` alongside it.
 * - Writes a dev-mode `mcp_config.json` that launches `${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs`
 *   targeting the repo's live `esbuild` output (`<repo>/plugins/starfire-media-finder/scripts/mcp-server.mjs`),
 *   giving true zero-restart hot-reload for MCP tools & MCP App resources.
 * - Registers the plugin via `consumer-workspace/.agents/plugins.json`.
 * - Initializes a genuine git repository in `consumer-workspace` so `agy` stops upward discovery cleanly.
 */
export function prepareDevSandbox({
  repoRoot = DEFAULT_REPO_ROOT,
  sandboxRoot = DEFAULT_DEV_SANDBOX_ROOT
} = {}) {
  const absRepoRoot = realpathSync(resolve(repoRoot));
  const sourcePluginDir = resolve(absRepoRoot, "plugins/starfire-media-finder");
  const sourceMcpBundle = resolve(sourcePluginDir, "scripts/mcp-server.mjs");
  const proxyScript = resolve(absRepoRoot, "scripts/dev-mcp-proxy.mjs");

  mkdirSync(resolve(sandboxRoot), { recursive: true });
  const absSandboxRoot = realpathSync(resolve(sandboxRoot));
  const consumerWorkspace = join(absSandboxRoot, "consumer-workspace");
  const devPluginsContainer = join(consumerWorkspace, "dev-plugins");
  const pluginDir = join(devPluginsContainer, "starfire-media-finder");
  const pluginScriptsDir = join(pluginDir, "scripts");
  const agentsDir = join(consumerWorkspace, ".agents");
  const statusFile = join(absSandboxRoot, ".dev-build-status.json");
  const pluginDataDir = join(absSandboxRoot, "plugin-data");

  mkdirSync(consumerWorkspace, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });

  // Clean up legacy symlink-based .agents/plugins if present from earlier dev runs
  rmSync(join(agentsDir, "plugins"), { recursive: true, force: true });

  // Initialize a real git repo in consumer-workspace so agy cleanly recognizes the workspace root
  if (!existsSync(join(consumerWorkspace, ".git", "HEAD"))) {
    rmSync(join(consumerWorkspace, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q"], { cwd: consumerWorkspace });
  }

  // Copy real plugin files (zero symlinks) cleanly
  rmSync(pluginDir, { recursive: true, force: true });
  mkdirSync(devPluginsContainer, { recursive: true });
  cpSync(sourcePluginDir, pluginDir, { recursive: true, force: true, dereference: true });

  // Copy real hot-reload proxy script into plugin scripts/
  mkdirSync(pluginScriptsDir, { recursive: true });
  const installedProxyPath = join(pluginScriptsDir, "dev-mcp-proxy.mjs");
  cpSync(proxyScript, installedProxyPath, { force: true });
  chmodSync(installedProxyPath, 0o755);

  // Write dev-mode mcp_config.json routing through the zero-restart hot-reload proxy
  // pointing directly to the live repo bundle so rebuilds take effect with zero copy delay.
  const devMcpConfig = {
    mcpServers: {
      api: {
        command: "node",
        args: [
          "${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs",
          "--target",
          sourceMcpBundle,
          "--status-file",
          statusFile
        ],
        env: {
          STARFIRE_ENABLE_NICHE_PROVIDER: "false",
          STARFIRE_DATA_DIR: pluginDataDir
        }
      }
    }
  };

  writeFileSync(join(pluginDir, "mcp_config.json"), `${JSON.stringify(devMcpConfig, null, 2)}\n`, "utf8");

  // Register via .agents/plugins.json (exact proven discovery layout)
  const pluginsJson = {
    entries: [
      {
        path: "dev-plugins",
        include_only: ["starfire-media-finder"]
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
        "# Starfire Dev Consumer Sandbox",
        "",
        "This isolated temporary workspace loads `starfire-media-finder` in **Zero-Restart Hot-Reload Mode**",
        "via `.agents/plugins.json` using real synced files (zero symlinks).",
        "Edits made in your development repository rebuild automatically (~30ms) and take effect on your",
        "very next prompt or tool call without restarting `agy`.",
        ""
      ].join("\n"),
      "utf8"
    );
  }

  return {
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
  const customDirIdx = process.argv.indexOf("--sandbox-dir");
  const sandboxRoot =
    customDirIdx !== -1 && process.argv[customDirIdx + 1]
      ? process.argv[customDirIdx + 1]
      : DEFAULT_DEV_SANDBOX_ROOT;
  const info = prepareDevSandbox({ sandboxRoot });
  console.log(JSON.stringify(info, null, 2));
}
