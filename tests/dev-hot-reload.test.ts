import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { loadHotReloadConfig } from "../kits/evidence-dev-kit/scripts/hot-reload-config.mjs";
import { prepareHotReloadSandbox } from "../kits/evidence-dev-kit/scripts/hot-reload-sandbox.mjs";
import { prepareDevSandbox } from "../scripts/dev-sandbox.mjs";

const ROOT = process.cwd();
const PROXY_SCRIPT = resolve(ROOT, "scripts/dev-mcp-proxy.mjs");
const DEV_TRY_SCRIPT = resolve(ROOT, "scripts/dev-try.mjs");

function makeMockWorkerSource(versionLabel: string, includeSecondTool: boolean): string {
  const tools = includeSecondTool
    ? [
        { name: "ping_version", description: "Return worker version", inputSchema: { type: "object", properties: {} } },
        { name: "second_tool", description: "Added dynamically in v2", inputSchema: { type: "object", properties: {} } }
      ]
    : [{ name: "ping_version", description: "Return worker version", inputSchema: { type: "object", properties: {} } }];

  return `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
        serverInfo: { name: "mock-hot-worker", version: ${JSON.stringify(versionLabel)} }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: ${JSON.stringify(tools)} }
    }) + "\\n");
    return;
  }
  if (msg.method === "resources/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: [{ uri: msg.params?.uri || "ui://test", mimeType: "text/plain", text: ${JSON.stringify(versionLabel)} }] }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: ${JSON.stringify(versionLabel)} }] }
    }) + "\\n");
  }
});
`;
}

describe("REQ-10: Zero-Restart Developer Mode (Hot-Reloading Stdio Proxy & Dev Sandbox)", () => {
  it("proactively emits notifications/tools/list_changed on symlinked target edit, surfaces build errors on tools/call & resources/read, and recovers from worker crashes without client restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "starfire-hot-proxy-test-"));
    const realDir = join(dir, "real-src");
    const linkDir = join(dir, "symlink-sandbox");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });

    const realWorkerPath = join(realDir, "worker.mjs");
    const symlinkWorkerPath = join(linkDir, "worker.mjs");
    const statusPath = join(linkDir, "build-status.json");

    writeFileSync(realWorkerPath, makeMockWorkerSource("version-1", false), "utf8");
    symlinkSync(realWorkerPath, symlinkWorkerPath);
    writeFileSync(statusPath, JSON.stringify({ ok: true, buildId: 1 }), "utf8");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [PROXY_SCRIPT, "--target", symlinkWorkerPath, "--status-file", statusPath, "--debounce-ms", "25"]
    });
    const client = new Client({ name: "persistent-agy-cli", version: "1.0.0" });

    let toolListChangedCount = 0;
    let resolveListChanged: (() => void) | null = null;
    const listChangedPromise = new Promise<void>((res) => {
      resolveListChanged = res;
    });

    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      toolListChangedCount += 1;
      if (resolveListChanged) {
        resolveListChanged();
        resolveListChanged = null;
      }
    });

    try {
      await client.connect(transport);

      // 1. Initial call hits v1 via symlinked worker
      const v1Tools = await client.listTools();
      expect(v1Tools.tools.map((t) => t.name)).toEqual(["ping_version"]);
      const v1Call = await client.callTool({ name: "ping_version", arguments: {} });
      expect((v1Call.content as Array<{ text: string }>)[0]?.text).toBe("version-1");

      // 2. Overwrite the REAL target file on disk (WITHOUT updating statusPath or sending any request)
      //    and verify proactive `notifications/tools/list_changed` fires via fs.watch on realpath!
      await new Promise((r) => setTimeout(r, 40));
      writeFileSync(realWorkerPath, makeMockWorkerSource("version-2", true), "utf8");

      await Promise.race([
        listChangedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for proactive notifications/tools/list_changed")), 3000)
        )
      ]);
      expect(toolListChangedCount).toBeGreaterThanOrEqual(1);

      // Same persistent client immediately sees v2 and the newly added tool
      const v2Call = await client.callTool({ name: "ping_version", arguments: {} });
      expect((v2Call.content as Array<{ text: string }>)[0]?.text).toBe("version-2");
      const v2Tools = await client.listTools();
      expect(v2Tools.tools.map((t) => t.name)).toEqual(["ping_version", "second_tool"]);

      // 3. Simulated compile error surfaces on BOTH tools/call AND resources/read without dropping session
      writeFileSync(
        statusPath,
        JSON.stringify({ ok: false, buildId: 1, error: "src/search/filter.ts:12:5: TS2304 Cannot find name foo" }),
        "utf8"
      );
      const errCall = await client.callTool({ name: "ping_version", arguments: {} });
      expect(errCall.isError).toBe(true);
      const errText = (errCall.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(errText).toContain("TS2304 Cannot find name foo");
      expect(errText).toContain("no CLI restart needed");

      await expect(client.readResource({ uri: "ui://test" })).rejects.toThrow(/Incremental build failed.*TS2304/);

      // 4. Fixing compile error restores both tools/call and resources/read on the same client
      writeFileSync(statusPath, JSON.stringify({ ok: true, buildId: 2 }), "utf8");
      const recoveredCall = await client.callTool({ name: "ping_version", arguments: {} });
      expect(recoveredCall.isError).toBeFalsy();
      expect((recoveredCall.content as Array<{ text: string }>)[0]?.text).toBe("version-2");

      const recoveredRes = await client.readResource({ uri: "ui://test" });
      expect((recoveredRes.contents[0] as { text?: string })?.text).toBe("version-2");

      // 5. Worker startup crash returns clean error without killing proxy, then recovers when fixed
      await new Promise((r) => setTimeout(r, 40));
      writeFileSync(realWorkerPath, 'process.stderr.write("boom\\n"); process.exit(1);\n', "utf8");
      writeFileSync(statusPath, JSON.stringify({ ok: true, buildId: 3 }), "utf8");
      const crashCall = await client.callTool({ name: "ping_version", arguments: {} });
      expect(crashCall.isError).toBe(true);
      expect((crashCall.content as Array<{ text: string }>)[0]?.text).toContain("exited unexpectedly");

      await new Promise((r) => setTimeout(r, 40));
      writeFileSync(realWorkerPath, makeMockWorkerSource("version-3-recovered", true), "utf8");
      writeFileSync(statusPath, JSON.stringify({ ok: true, buildId: 4 }), "utf8");
      const postCrashCall = await client.callTool({ name: "ping_version", arguments: {} });
      expect(postCrashCall.isError).toBeFalsy();
      expect((postCrashCall.content as Array<{ text: string }>)[0]?.text).toBe("version-3-recovered");
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prepares an isolated dev sandbox workspace with real git root, real non-symlinked files, .agents/plugins.json, and passes `agy plugin validate --strict`", () => {
    const dir = mkdtempSync(join(tmpdir(), "starfire-dev-sandbox-test-"));
    try {
      const info = prepareDevSandbox({ repoRoot: ROOT, sandboxRoot: dir });

      // Genuine git repository root (not an empty .git dir)
      expect(existsSync(join(info.consumerWorkspace, ".git", "HEAD"))).toBe(true);

      // Registered via .agents/plugins.json (exact proven discovery layout)
      const pluginsJson = JSON.parse(
        readFileSync(join(info.consumerWorkspace, ".agents", "plugins.json"), "utf8")
      ) as { entries: Array<{ path: string; include_only?: string[] }> };
      expect(pluginsJson.entries).toEqual([
        { path: "dev-plugins", include_only: ["starfire-media-finder"] }
      ]);

      // Zero symlinks inside pluginDir so Go's filepath.WalkDir never skips files/dirs
      for (const rel of [
        "plugin.json",
        "skills",
        "skills/media-find/SKILL.md",
        "rules",
        "rules/AGENTS.md",
        "hooks.json",
        "scripts/write-gate.mjs",
        "scripts/secret-guard.mjs",
        "scripts/dev-mcp-proxy.mjs"
      ]) {
        const st = lstatSync(join(info.pluginDir, rel));
        expect(st.isSymbolicLink(), `Expected real file/dir (no symlink) at ${rel}`).toBe(false);
      }

      const mcpCfg = JSON.parse(readFileSync(join(info.pluginDir, "mcp_config.json"), "utf8")) as {
        mcpServers: { api: { args: string[] } };
      };
      expect(mcpCfg.mcpServers.api.args).toContain("${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs");
      expect(mcpCfg.mcpServers.api.args).toContain(
        resolve(ROOT, "plugins/starfire-media-finder/scripts/mcp-server.mjs")
      );

      const report = JSON.parse(
        execFileSync("agy", ["plugin", "validate", info.pluginDir, "--strict", "--json"], {
          encoding: "utf8"
        })
      ) as {
        name: string;
        findings: unknown[];
        components: { skills: number; rules: number; hooks: number; mcpServers: number };
      };

      expect(report.name).toBe("starfire-media-finder");
      expect(report.findings).toEqual([]);
      expect(report.components).toMatchObject({
        skills: 1,
        rules: 1,
        hooks: 2,
        mcpServers: 1
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dev-try CLI runs sub-second status and search checks directly against the bundled server", () => {
    const statusOut = execFileSync(process.execPath, [DEV_TRY_SCRIPT, "status"], {
      cwd: ROOT,
      encoding: "utf8"
    });
    expect(statusOut).toContain('"nicheProviderEnabled": false');

    const searchOut = execFileSync(process.execPath, [DEV_TRY_SCRIPT, "search", "沙丘2 2024 4K"], {
      cwd: ROOT,
      env: { ...process.env, STARFIRE_PANSOU_MODE: "demo" },
      encoding: "utf8"
    });
    expect(searchOut).toContain("沙丘2");
    expect(searchOut).toContain("| # | 来源 | 资源标题 |");
  });

  it("REQ-14: generalizes hot-reload sandbox to a synthetic third-party plugin repo, preserves extra mcpServers, and blocks path traversal", async () => {
    const repo = mkdtempSync(join(tmpdir(), "third-party-plugin-repo-"));
    const sandboxDir = mkdtempSync(join(tmpdir(), "third-party-sandbox-"));
    try {
      const pluginDir = join(repo, "plugins/acme-helper");
      mkdirSync(join(pluginDir, "scripts"), { recursive: true });
      writeFileSync(
        join(pluginDir, "plugin.json"),
        JSON.stringify({ name: "acme-helper", version: "0.1.0", description: "Synthetic test plugin" }),
        "utf8"
      );
      writeFileSync(
        join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            primary: {
              command: "node",
              args: ["scripts/mcp-server.mjs"],
              env: { EXISTING_NON_SECRET: "keep-me" }
            },
            secondary: { command: "node", args: ["scripts/extra.mjs"] }
          }
        }),
        "utf8"
      );
      writeFileSync(join(pluginDir, "scripts/mcp-server.mjs"), "// noop\n", "utf8");
      writeFileSync(
        join(repo, "dev-hot-reload.json"),
        JSON.stringify({
          pluginName: "acme-helper",
          pluginDir: "plugins/acme-helper",
          mcpServerKey: "primary",
          mcpTargetScript: "scripts/mcp-server.mjs",
          mcpEnv: { ACME_MODE: "dev" },
          dataDirEnvVar: "ACME_DATA_DIR"
        }),
        "utf8"
      );

      const info = prepareHotReloadSandbox({ repoRoot: repo, sandboxRoot: sandboxDir });
      expect(info.pluginName).toBe("acme-helper");
      expect(existsSync(join(info.consumerWorkspace, ".git/HEAD"))).toBe(true);
      expect(lstatSync(join(info.pluginDir, "scripts/dev-mcp-proxy.mjs")).isSymbolicLink()).toBe(false);

      const mcpCfg = JSON.parse(readFileSync(join(info.pluginDir, "mcp_config.json"), "utf8")) as {
        mcpServers: Record<string, { args: string[]; env?: Record<string, string> }>;
      };
      expect(mcpCfg.mcpServers.primary?.args).toContain("${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs");
      expect(mcpCfg.mcpServers.primary?.env?.EXISTING_NON_SECRET).toBe("keep-me");
      expect(mcpCfg.mcpServers.primary?.env?.ACME_MODE).toBe("dev");
      expect(mcpCfg.mcpServers.primary?.env?.ACME_DATA_DIR).toBe(info.pluginDataDir);
      expect(mcpCfg.mcpServers.secondary?.args).toEqual(["scripts/extra.mjs"]);

      // Path traversal, pluginDir=".", prototype pollution key, configPath escape, and symlink escape must all be rejected
      writeFileSync(
        join(repo, "dev-hot-reload.json"),
        JSON.stringify({
          pluginName: "acme-helper",
          pluginDir: "../escape",
          mcpTargetScript: "scripts/mcp-server.mjs"
        }),
        "utf8"
      );
      expect(() => loadHotReloadConfig(repo)).toThrow(/escapes repo root/);

      writeFileSync(
        join(repo, "dev-hot-reload.json"),
        JSON.stringify({
          pluginName: "acme-helper",
          pluginDir: ".",
          mcpTargetScript: "scripts/mcp-server.mjs"
        }),
        "utf8"
      );
      expect(() => loadHotReloadConfig(repo)).toThrow(/dedicated subdirectory/);

      writeFileSync(
        join(repo, "dev-hot-reload.json"),
        JSON.stringify({
          pluginName: "acme-helper",
          pluginDir: "plugins/acme-helper",
          mcpServerKey: "__proto__",
          mcpTargetScript: "scripts/mcp-server.mjs"
        }),
        "utf8"
      );
      expect(() => loadHotReloadConfig(repo)).toThrow(/disallowed "mcpServerKey"/);

      expect(() => loadHotReloadConfig(repo, "../outside.json")).toThrow(/escapes repo root/);

      const outsideDir = mkdtempSync(join(tmpdir(), "outside-symlink-target-"));
      try {
        writeFileSync(join(outsideDir, "secret.txt"), "nope", "utf8");
        symlinkSync(outsideDir, join(pluginDir, "linked-outside"));
        writeFileSync(
          join(repo, "dev-hot-reload.json"),
          JSON.stringify({
            pluginName: "acme-helper",
            pluginDir: "plugins/acme-helper",
            mcpTargetScript: "scripts/mcp-server.mjs",
            watchAssetDirs: ["linked-outside"]
          }),
          "utf8"
        );
        expect(() => loadHotReloadConfig(repo)).toThrow(/symlink outside repo root/);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }

      // Dynamic esbuild resolution & non-primary target rebuild must NOT trigger spurious sandbox wipe
      const watchScript = resolve(ROOT, "kits/evidence-dev-kit/scripts/hot-reload-watch.mjs");
      const fakeEsbuildDir = join(repo, "node_modules/esbuild");
      mkdirSync(fakeEsbuildDir, { recursive: true });
      mkdirSync(join(repo, "src"), { recursive: true });
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "acme", type: "module" }), "utf8");
      writeFileSync(join(repo, "src/index.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(join(repo, "src/cli.ts"), "export const b = 2;\n", "utf8");
      writeFileSync(
        join(fakeEsbuildDir, "index.js"),
        `const fs = require("node:fs");
module.exports.context = async (opts) => {
  const plugins = opts.plugins || [];
  return {
    watch: async () => {
      fs.writeFileSync(opts.outfile, "// built " + Date.now() + "\\n");
      for (const p of plugins) {
        let onEndCb;
        p.setup({ onStart: () => {}, onEnd: (cb) => { onEndCb = cb; } });
        if (onEndCb) onEndCb({ errors: [] });
      }
    },
    dispose: async () => {}
  };
};`,
        "utf8"
      );
      rmSync(join(pluginDir, "linked-outside"), { force: true });
      writeFileSync(
        join(repo, "dev-hot-reload.json"),
        JSON.stringify({
          pluginName: "acme-helper",
          pluginDir: "plugins/acme-helper",
          mcpServerKey: "primary",
          mcpTargetScript: "scripts/mcp-server.mjs",
          esbuildTargets: [
            { label: "mcp-server.mjs", entry: "src/index.ts", outfile: "plugins/acme-helper/scripts/mcp-server.mjs" },
            { label: "secrets-cli.mjs", entry: "src/cli.ts", outfile: "plugins/acme-helper/scripts/secrets-cli.mjs" }
          ],
          watchAssetDirs: ["scripts"]
        }),
        "utf8"
      );

      // Run watcher until both targets report rebuild (event-driven, 5s timeout guard) + 150ms settle
      const watcherOut = await new Promise<string>((resolveOut, rejectOut) => {
        import("node:child_process").then(({ spawn }) => {
          const child = spawn(
            process.execPath,
            [watchScript, "--repo", repo, "--sandbox-dir", sandboxDir],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          let buf = "";
          let finished = false;
          let settleTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (err?: Error) => {
            if (finished) return;
            finished = true;
            clearTimeout(hardTimer);
            if (settleTimer) clearTimeout(settleTimer);
            child.kill("SIGTERM");
            child.once("exit", () => (err ? rejectOut(err) : resolveOut(buf)));
          };
          const hardTimer = setTimeout(() => {
            finish(new Error(`Timed out waiting for hot-reload-watch rebuilds. Output:\n${buf}`));
          }, 5000);
          const checkReady = () => {
            if (
              !settleTimer &&
              buf.includes("Rebuilt mcp-server.mjs") &&
              buf.includes("Rebuilt secrets-cli.mjs")
            ) {
              settleTimer = setTimeout(() => finish(), 150);
            }
          };
          child.stdout.on("data", (d) => {
            buf += d.toString("utf8");
            checkReady();
          });
          child.stderr.on("data", (d) => {
            buf += d.toString("utf8");
          });
          child.on("error", (err) => finish(err));
        });
      });
      expect(watcherOut).toContain("Rebuilt mcp-server.mjs");
      expect(watcherOut).toContain("Rebuilt secrets-cli.mjs");
      expect(watcherOut).not.toContain("Synced scripts/secrets-cli.mjs");
      const status = JSON.parse(readFileSync(join(sandboxDir, ".dev-build-status.json"), "utf8")) as {
        ok: boolean;
        buildId: number;
      };
      expect(status.ok).toBe(true);
      expect(status.buildId).toBe(2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });
});
