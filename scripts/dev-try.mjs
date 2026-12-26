#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SCRIPT = resolve(ROOT, "plugins/starfire-media-finder/scripts/mcp-server.mjs");

function printUsage() {
  console.log(
    [
      "Starfire Dev Quick-Try CLI (instant sub-second MCP tool verification, no LLM needed)",
      "",
      "Usage:",
      '  npm run dev:try -- search "<query>"   Run search_media_resources and print CLI Markdown',
      '  npm run dev:try -- resolve "<query>"  Run resolve_media_metadata and print JSON',
      "  npm run dev:try -- status             Run check_adapter_status",
      '  npm run dev:try -- card "<query>"     Run search + read ui://media-finder/results-card.html'
    ].join("\n")
  );
}

async function main() {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h") {
    printUsage();
    return;
  }

  if (!existsSync(MCP_SCRIPT)) {
    execFileSync(process.execPath, [resolve(ROOT, "scripts/build-plugin.mjs")], {
      cwd: ROOT,
      stdio: "inherit"
    });
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SCRIPT],
    env: process.env
  });
  const client = new Client({ name: "starfire-dev-try", version: "1.0.0" });
  await client.connect(transport);

  try {
    const query = rest.join(" ").trim();
    if (subcmd === "status") {
      const res = await client.callTool({ name: "check_adapter_status", arguments: {} });
      console.log(res.content?.[0]?.text ?? "");
      return;
    }

    if (subcmd === "resolve") {
      if (!query) throw new Error('Usage: npm run dev:try -- resolve "<query>"');
      const res = await client.callTool({ name: "resolve_media_metadata", arguments: { query } });
      console.log(res.content?.[0]?.text ?? "");
      return;
    }

    if (subcmd === "search") {
      if (!query) throw new Error('Usage: npm run dev:try -- search "<query>"');
      const res = await client.callTool({ name: "search_media_resources", arguments: { query } });
      console.log(res.content?.[0]?.text ?? "");
      return;
    }

    if (subcmd === "card") {
      if (!query) throw new Error('Usage: npm run dev:try -- card "<query>"');
      await client.callTool({ name: "search_media_resources", arguments: { query } });
      const card = await client.readResource({ uri: "ui://media-finder/results-card.html" });
      const html = String(card.contents?.[0]?.text ?? "");
      console.log(
        `MCP App Card OK: mimeType=${card.contents?.[0]?.mimeType}, bytes=${html.length}, containsTitle=${html.includes(query.split(" ")[0] ?? "")}`
      );
      return;
    }

    printUsage();
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`[dev:try] Error: ${err.message}`);
  process.exit(1);
});
