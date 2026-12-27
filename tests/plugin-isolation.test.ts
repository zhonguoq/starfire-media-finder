import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { containsSecretPattern } from "../src/security/redactor.js";

const ROOT = process.cwd();
const PLUGIN_DIR = resolve(ROOT, "plugins/starfire-media-finder");

describe("REQ-05 & REQ-06: Distributable plugin structure, dev-vs-usage separation & secret hygiene", () => {
  it("enforces strict dev-vs-usage separation (dev repo loads only evidence-dev-kit, NOT starfire-media-finder)", () => {
    expect(existsSync(resolve(ROOT, ".agents/plugins"))).toBe(false);
    expect(existsSync(resolve(ROOT, ".agents/plugins/media-finder"))).toBe(false);
    expect(existsSync(resolve(ROOT, ".agents/plugins/starfire-media-finder"))).toBe(false);

    const pluginsJsonPath = resolve(ROOT, ".agents/plugins.json");
    expect(existsSync(pluginsJsonPath)).toBe(true);
    const pluginsJson = JSON.parse(readFileSync(pluginsJsonPath, "utf8")) as {
      entries: Array<{ path: string; include_only?: string[] }>;
    };
    expect(pluginsJson.entries).toEqual([
      {
        path: "kits",
        include_only: ["evidence-dev-kit"]
      }
    ]);
  });

  it("contains all required self-contained Antigravity plugin bundle artifacts in plugins/starfire-media-finder/", () => {
    const requiredFiles = [
      "plugin.json",
      "README.md",
      "assets/logo.svg",
      "mcp_config.json",
      "hooks.json",
      "scripts/mcp-server.mjs",
      "scripts/secrets-cli.mjs",
      "scripts/pansou-cli.mjs",
      "scripts/write-gate.mjs",
      "scripts/secret-guard.mjs",
      "skills/media-find/SKILL.md",
      "rules/AGENTS.md"
    ];

    for (const rel of requiredFiles) {
      expect(existsSync(resolve(PLUGIN_DIR, rel)), `Missing distributable plugin file: ${rel}`).toBe(true);
    }

    // Ensure mcp_config.json references self-contained ${PLUGIN_ROOT}/scripts/mcp-server.mjs with no relative repo escape
    const mcpConfigRaw = readFileSync(resolve(PLUGIN_DIR, "mcp_config.json"), "utf8");
    expect(mcpConfigRaw).toContain("${PLUGIN_ROOT}/scripts/mcp-server.mjs");
    expect(mcpConfigRaw).not.toContain("../");
  });

  it("keeps plugin manifests, configs, and .env.example free of plaintext secrets", () => {
    const filesToCheck = [
      resolve(PLUGIN_DIR, "plugin.json"),
      resolve(PLUGIN_DIR, "mcp_config.json"),
      resolve(PLUGIN_DIR, "hooks.json"),
      resolve(ROOT, ".env.example")
    ];

    for (const file of filesToCheck) {
      const content = readFileSync(file, "utf8");
      expect(containsSecretPattern(content), `Potential secret pattern in ${file}`).toBe(false);
    }

    const mcpConfig = JSON.parse(readFileSync(resolve(PLUGIN_DIR, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    const envKeys = Object.keys(mcpConfig.mcpServers["api"]?.env ?? {});
    for (const forbidden of [
      "TMDB_API_KEY",
      "BGM_PAT",
      "BAIDU_BDUSS",
      "BAIDU_STOKEN",
      "PAN115_COOKIE",
      "PAN115_CLIENT_ID",
      "PAN115_ACCESS_TOKEN",
      "PAN115_REFRESH_TOKEN"
    ]) {
      expect(envKeys).not.toContain(forbidden);
    }
  });

  it("SKILL.md meets Agent Skills size limits and declares negative triggers", () => {
    const skillPath = resolve(PLUGIN_DIR, "skills/media-find/SKILL.md");
    const content = readFileSync(skillPath, "utf8");
    const lines = content.split("\n");
    expect(lines.length).toBeLessThan(500);
    expect(content).toContain("name: media-find");
    expect(content).toMatch(/Do NOT activate/i);
  });

  it("passes `agy plugin validate plugins/starfire-media-finder --strict` with zero findings and expected components", () => {
    const output = execFileSync(
      "agy",
      ["plugin", "validate", PLUGIN_DIR, "--strict", "--json"],
      { encoding: "utf8" }
    );
    const report = JSON.parse(output) as {
      name?: string;
      manifest?: string;
      findings?: unknown[];
      components?: {
        skills?: number;
        rules?: number;
        hooks?: number;
        mcpServers?: number;
      };
    };
    expect(report.name).toBe("starfire-media-finder");
    expect(report.manifest).toBe("plugin.json");
    expect(report.findings).toEqual([]);
    expect(report.components).toMatchObject({
      skills: 1,
      rules: 1,
      hooks: 2,
      mcpServers: 1
    });
  });
});
