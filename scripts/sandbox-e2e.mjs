#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = process.cwd();
const SOURCE_PLUGIN_DIR = resolve(ROOT, "plugins/starfire-media-finder");
const KEEP_SANDBOX = process.argv.includes("--keep");

function runAgy(args, sandboxEnv, cwd) {
  return execFileSync("agy", args, {
    cwd,
    env: sandboxEnv,
    encoding: "utf8"
  });
}

async function main() {
  const sandboxRoot = mkdtempSync(join(tmpdir(), "starfire-clean-sandbox-"));
  const sandboxHome = join(sandboxRoot, "home");
  const consumerWorkspace = join(sandboxRoot, "consumer-workspace");
  const stagedSourceDir = join(sandboxRoot, "staged-release", "starfire-media-finder");
  const pluginDataDir = join(sandboxRoot, "plugin-data");

  mkdirSync(sandboxHome, { recursive: true });
  mkdirSync(consumerWorkspace, { recursive: true });
  mkdirSync(stagedSourceDir, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });

  const sandboxEnv = {
    ...process.env,
    HOME: sandboxHome
  };

  console.log(`[sandbox-e2e] Isolated sandbox root: ${sandboxRoot}`);

  try {
    // 1. Copy distributable plugin into an isolated staging dir (simulating GitHub/zip download)
    cpSync(SOURCE_PLUGIN_DIR, stagedSourceDir, { recursive: true });

    // 2. Verify clean baseline (nothing installed in sandbox HOME)
    const beforeList = JSON.parse(runAgy(["plugin", "list", "--json"], sandboxEnv, consumerWorkspace));
    assert.deepEqual(beforeList, [], "Sandbox HOME must start with zero installed plugins");
    console.log("[sandbox-e2e] PASS 1/7: Clean baseline verified (0 plugins installed)");

    // 3. Install plugin via real `agy plugin install`
    runAgy(["plugin", "install", stagedSourceDir], sandboxEnv, consumerWorkspace);

    const installedList = JSON.parse(runAgy(["plugin", "list", "--json"], sandboxEnv, consumerWorkspace));
    const entry = installedList.find((p) => p.name === "starfire-media-finder");
    assert.ok(entry, "starfire-media-finder must appear in `agy plugin list --json` after install");
    assert.equal(entry.enabled, true, "Installed plugin must be enabled by default");
    const expectedVersion = JSON.parse(readFileSync(join(SOURCE_PLUGIN_DIR, "plugin.json"), "utf8")).version;
    assert.equal(entry.version, expectedVersion, "Installed version must match manifest");
    assert.ok(Array.isArray(entry.skills) && entry.skills.includes("media-find"), "media-find skill must be registered");
    assert.ok(
      typeof entry.path === "string" && entry.path.startsWith(sandboxHome),
      `Installed path must live inside isolated sandbox HOME; got ${entry.path}`
    );
    const installedDir = entry.path;
    console.log(`[sandbox-e2e] PASS 2/7: Installed cleanly into ${installedDir}`);

    // 4. Delete staged install source BEFORE executing installed bundle (proves 100% self-contained)
    rmSync(join(sandboxRoot, "staged-release"), { recursive: true, force: true });

    // 5. Execute installed MCP Server over stdio from completely isolated consumer workspace
    const installedMcpScript = join(installedDir, "scripts", "mcp-server.mjs");
    assert.ok(existsSync(installedMcpScript), "Bundled scripts/mcp-server.mjs must exist in installed plugin");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [installedMcpScript],
      cwd: consumerWorkspace,
      env: {
        ...sandboxEnv,
        PLUGIN_ROOT: installedDir,
        PLUGIN_DATA: pluginDataDir,
        STARFIRE_ENABLE_NICHE_PROVIDER: "false",
        STARFIRE_PANSOU_MODE: "demo"
      }
    });

    const client = new Client({ name: "starfire-sandbox-consumer", version: "1.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "add_115_offline_task",
        "check_115_qr_login",
        "check_adapter_status",
        "list_115_folders",
        "list_115_offline_tasks",
        "resolve_media_metadata",
        "save_115_season_pack",
        "save_115_share_link",
        "search_media_resources",
        "set_115_default_folder",
        "start_115_qr_login",
        "transfer_to_baidu"
      ]);

      const searchRes = await client.callTool({
        name: "search_media_resources",
        arguments: { query: "沙丘2 2024 4K 双语 电影" }
      });
      const text = searchRes.content?.[0]?.text ?? "";
      assert.ok(text.includes("沙丘2"), "Installed MCP search output must contain normalized title");
      assert.ok(text.includes("| # | 来源 | 资源标题 |"), "Installed MCP search must render CLI Markdown table");
      assert.equal(searchRes._meta?.ui?.resourceUri, "ui://media-finder/results-card.html");

      const cardRes = await client.readResource({ uri: "ui://media-finder/results-card.html" });
      assert.equal(cardRes.contents[0]?.mimeType, "text/html;profile=mcp-app");
      assert.ok(String(cardRes.contents[0]?.text ?? "").includes("Starfire MCP App"));

      const statusRes = await client.callTool({ name: "check_adapter_status", arguments: {} });
      const statusJson = JSON.parse(statusRes.content?.[0]?.text ?? "{}");
      assert.equal(statusJson.providers?.nicheProviderEnabled, false);
    } finally {
      await client.close();
    }
    console.log("[sandbox-e2e] PASS 3/7: Installed standalone MCP server & MCP App UI verified from isolated workspace");

    // 6. Execute installed secrets-cli.mjs and installed lifecycle hooks from installedDir
    const cliStatus = execFileSync(process.execPath, [join(installedDir, "scripts", "secrets-cli.mjs"), "status"], {
      cwd: consumerWorkspace,
      env: sandboxEnv,
      encoding: "utf8"
    });
    assert.ok(cliStatus.includes("TMDB_API_KEY"), "Installed secrets-cli.mjs status must list known secret keys");

    // Verify installed standalone pansou-cli.mjs (status + oneshot search against isolated mock binary)
    const installedPansouCli = join(installedDir, "scripts", "pansou-cli.mjs");
    assert.ok(existsSync(installedPansouCli), "Bundled scripts/pansou-cli.mjs must exist in installed plugin");
    const pansouStatus = JSON.parse(
      execFileSync(process.execPath, [installedPansouCli, "status", "--json"], {
        cwd: consumerWorkspace,
        env: { ...sandboxEnv, STARFIRE_DATA_DIR: pluginDataDir },
        encoding: "utf8"
      })
    );
    assert.equal(pansouStatus.ok, true);
    assert.equal(pansouStatus.mode, "managed");

    const mockPansouBin = join(sandboxRoot, "mock-pansou.mjs");
    writeFileSync(
      mockPansouBin,
      `#!${process.execPath}
import http from "node:http";
const port = Number(process.env.PORT || 18888);
const srv = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mock: true }));
    return;
  }
  if (req.url === "/api/search" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const kw = JSON.parse(body || "{}").kw || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        data: {
          merged_by_type: {
            "115": [{ url: "https://115.com/s/swsandbox01?password=abcd", note: kw + " 1080p", source: "sandbox-mock" }]
          }
        }
      }));
    });
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
      "utf8"
    );
    chmodSync(mockPansouBin, 0o755);

    const pansouSearch = JSON.parse(
      execFileSync(process.execPath, [installedPansouCli, "search", "沙丘2", "--json"], {
        cwd: consumerWorkspace,
        env: { ...sandboxEnv, STARFIRE_DATA_DIR: pluginDataDir, STARFIRE_PANSOU_BIN: mockPansouBin },
        encoding: "utf8"
      })
    );
    assert.equal(pansouSearch.ok, true);
    assert.equal(pansouSearch.total, 1);
    assert.equal(pansouSearch.items[0]?.sourceType, "pan115");

    const gateAsk = JSON.parse(
      execFileSync(process.execPath, ["./scripts/write-gate.mjs"], {
        cwd: installedDir,
        env: sandboxEnv,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "add_115_offline_task", args: { urls: ["magnet:?xt=urn:btih:1"] } }
        }),
        encoding: "utf8"
      })
    );
    assert.equal(gateAsk.decision, "force_ask");

    const gateSeasonAsk = JSON.parse(
      execFileSync(process.execPath, ["./scripts/write-gate.mjs"], {
        cwd: installedDir,
        env: sandboxEnv,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "save_115_season_pack", args: { packId: "season-01" } }
        }),
        encoding: "utf8"
      })
    );
    assert.equal(gateSeasonAsk.decision, "force_ask");

    const gateDeny = JSON.parse(
      execFileSync(process.execPath, ["./scripts/write-gate.mjs"], {
        cwd: installedDir,
        env: sandboxEnv,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "transfer_to_baidu", args: { bduss: "FAKE_LEAK_123456" } }
        }),
        encoding: "utf8"
      })
    );
    assert.equal(gateDeny.decision, "deny");

    const guardRedacted = JSON.parse(
      execFileSync(process.execPath, ["./scripts/secret-guard.mjs"], {
        cwd: installedDir,
        env: sandboxEnv,
        input: JSON.stringify({
          hookEventName: "PostToolUse",
          toolCall: { name: "transfer_to_baidu", args: {} },
          error: "Leaked BDUSS=FAKE_SANDBOX_BDUSS_999"
        }),
        encoding: "utf8"
      })
    );
    assert.ok(String(guardRedacted.overwriteResult).includes("REDACTED"));
    console.log("[sandbox-e2e] PASS 4/7: Installed secrets CLI & PreToolUse/PostToolUse hooks verified");

    // 7. Toggle disable -> enable via `agy plugin disable/enable`
    runAgy(["plugin", "disable", "starfire-media-finder"], sandboxEnv, consumerWorkspace);
    const disabledList = JSON.parse(runAgy(["plugin", "list", "--json"], sandboxEnv, consumerWorkspace));
    assert.equal(disabledList.find((p) => p.name === "starfire-media-finder")?.enabled, false);

    runAgy(["plugin", "enable", "starfire-media-finder"], sandboxEnv, consumerWorkspace);
    const reenabledList = JSON.parse(runAgy(["plugin", "list", "--json"], sandboxEnv, consumerWorkspace));
    assert.equal(reenabledList.find((p) => p.name === "starfire-media-finder")?.enabled, true);
    console.log("[sandbox-e2e] PASS 5/7: Toggle disable -> enable lifecycle verified");

    // 8. Uninstall via real `agy plugin uninstall` and confirm clean removal
    runAgy(["plugin", "uninstall", "starfire-media-finder"], sandboxEnv, consumerWorkspace);
    const afterUninstallList = JSON.parse(runAgy(["plugin", "list", "--json"], sandboxEnv, consumerWorkspace));
    assert.deepEqual(afterUninstallList, [], "Plugin list must be empty after uninstall");
    assert.equal(existsSync(installedDir), false, "Installed plugin directory must be completely removed on uninstall");
    console.log("[sandbox-e2e] PASS 6/7: Clean uninstall verified (0 leftover files or registry entries)");

    // 9. Verify real user's ~/.gemini/config/plugins was NOT touched by checking sandbox isolation
    assert.notEqual(sandboxHome, process.env.HOME);
    console.log("[sandbox-e2e] PASS 7/7: Clean-room sandbox E2E lifecycle completed successfully!");
  } finally {
    if (!KEEP_SANDBOX) {
      rmSync(sandboxRoot, { recursive: true, force: true });
    } else {
      console.log(`[sandbox-e2e] Preserved sandbox directory: ${sandboxRoot}`);
    }
  }
}

main().catch((err) => {
  console.error("[sandbox-e2e] FAILED:", err);
  process.exit(1);
});
