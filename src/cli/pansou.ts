#!/usr/bin/env node
import { isValidReleaseTag, loadConfig } from "../config.js";
import { ManagedPanSouRunner } from "../search/managed-pansou.js";
import { redactString, redactUnknown } from "../security/redactor.js";
import { createProxyAwareFetch } from "../utils/http.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

function printUsage(): void {
  process.stdout.write(
    [
      "Starfire PanSou On-Demand CLI (zero Docker required)",
      "",
      "Usage:",
      "  pansou-cli search <keyword...> [--json] [--cloud 115,baidu,magnet] [--limit 15] [--timeout 25000] [--refresh]",
      "  pansou-cli status [--json]",
      "  pansou-cli update [--force] [--tag <tag>] [--json]",
      "  pansou-cli doctor [--json]",
      ""
    ].join("\n")
  );
}

interface ParsedArgs {
  positional: string[];
  json: boolean;
  force: boolean;
  refresh: boolean;
  cloud?: string[];
  limit?: number;
  timeout?: number;
  tag?: string;
}

function parseFlags(rawArgs: string[]): ParsedArgs {
  const out: ParsedArgs = {
    positional: [],
    json: false,
    force: false,
    refresh: false
  };

  const requireValue = (flag: string, idx: number): string => {
    const val = rawArgs[idx + 1];
    if (val === undefined || val.startsWith("--") || val.trim() === "") {
      throw new Error(`Missing or invalid value for ${flag}`);
    }
    return val.trim();
  };

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]!;
    if (arg === "--json") {
      out.json = true;
    } else if (arg === "--force") {
      out.force = true;
    } else if (arg === "--refresh") {
      out.refresh = true;
    } else if (arg === "--cloud") {
      const val = requireValue("--cloud", i);
      const clouds = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (clouds.length === 0) throw new Error("Invalid value for --cloud");
      out.cloud = clouds;
      i += 1;
    } else if (arg === "--limit") {
      const val = requireValue("--limit", i);
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --limit value "${val}": must be a positive integer`);
      }
      out.limit = n;
      i += 1;
    } else if (arg === "--timeout") {
      const val = requireValue("--timeout", i);
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid --timeout value "${val}": must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
      }
      out.timeout = n;
      i += 1;
    } else if (arg === "--tag") {
      const val = requireValue("--tag", i);
      if (!isValidReleaseTag(val)) {
        throw new Error(`Invalid --tag value "${val}"`);
      }
      out.tag = val;
      i += 1;
    } else if (arg === "--oneshot") {
      // CLI always runs oneshot; accepted for backwards-compatible scripts
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h") {
    printUsage();
    return;
  }

  const wantJsonFallback = rest.includes("--json");
  let flags: ParsedArgs;
  try {
    flags = parseFlags(rest);
  } catch (err) {
    const msg = redactString(err instanceof Error ? err.message : String(err));
    if (wantJsonFallback) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`[pansou-cli] Error: ${msg}\n`);
    }
    process.exit(1);
  }
  const config = loadConfig();
  const fetchImpl = createProxyAwareFetch();
  const runner = new ManagedPanSouRunner({
    config,
    fetchImpl,
    onProgress: (msg) => {
      process.stderr.write(`${redactString(msg)}\n`);
    }
  });

  process.once("SIGINT", () => {
    void runner.stop().finally(() => process.exit(130));
  });
  process.once("SIGTERM", () => {
    void runner.stop().finally(() => process.exit(143));
  });

  try {
    if (subcmd === "status") {
      const status = redactUnknown(runner.getStatus());
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, mode: config.pansouMode, ...status }, null, 2)}\n`);
      } else {
        process.stdout.write(
          [
            `PanSou Mode: ${config.pansouMode}`,
            `Binary Installed: ${status.binaryInstalled} (${status.binarySource})`,
            `Binary Path: ${status.binaryPath}`,
            `Cache Dir: ${status.cacheDir}`,
            `Release: ${status.releaseRepo}@${status.releaseTag}`,
            `Installed Tag: ${status.meta?.tag ?? "none"}`,
            `Proxy Configured: ${status.proxyConfigured}`,
            `Idle TTL: ${status.idleTtlMs}ms`,
            ""
          ].join("\n")
        );
      }
      return;
    }

    if (subcmd === "update") {
      const ensured = await runner.ensureBinary({
        forceUpdate: flags.force,
        checkForUpdate: true,
        releaseTag: flags.tag
      });
      const payload = redactUnknown({
        ok: true,
        source: ensured.source,
        binaryPath: ensured.binaryPath,
        meta: ensured.meta
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        process.stdout.write(
          `PanSou binary updated: ${payload.binaryPath} (tag=${payload.meta?.tag ?? "unknown"}, sha256=${payload.meta?.sha256?.slice(0, 12) ?? "n/a"})\n`
        );
      }
      return;
    }

    if (subcmd === "doctor") {
      const report = redactUnknown(await runner.doctor());
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(
          [
            `PanSou Doctor: OK (${report.startupMs}ms startup)`,
            `Binary: ${report.binaryPath} (${report.binarySource})`,
            `Cache Dir: ${report.cacheDir}`,
            `Proxy Configured: ${report.proxyConfigured}`,
            `Health: ${JSON.stringify(report.health)}`,
            ""
          ].join("\n")
        );
      }
      return;
    }

    if (subcmd === "search") {
      const query = flags.positional.join(" ").trim();
      if (!query) {
        throw new Error('Usage: pansou-cli search "<keyword>" [--json] [--cloud 115,baidu,magnet] [--limit 15]');
      }
      const items = await runner.search([query], {
        cloudTypes: flags.cloud,
        forceRefresh: flags.refresh,
        timeoutMs: flags.timeout,
        oneshot: true
      });
      const limited = flags.limit ? items.slice(0, flags.limit) : items;
      const safeItems = redactUnknown(limited);
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, query, total: items.length, items: safeItems }, null, 2)}\n`
        );
      } else {
        if (safeItems.length === 0) {
          process.stdout.write(`No results found for "${query}".\n`);
          return;
        }
        process.stdout.write(`Found ${items.length} results for "${query}" (showing ${safeItems.length}):\n\n`);
        safeItems.forEach((item, idx) => {
          const code = item.extractCode ? ` [code: ${item.extractCode}]` : "";
          process.stdout.write(`${idx + 1}. [${item.sourceType}] ${item.title}${code}\n   ${item.url}\n`);
        });
      }
      return;
    }

    throw new Error(`Unknown subcommand: ${subcmd}`);
  } catch (err) {
    const msg = redactString(err instanceof Error ? err.message : String(err));
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`[pansou-cli] Error: ${msg}\n`);
    }
    process.exitCode = 1;
  } finally {
    await runner.stop();
  }
}

main().catch((err) => {
  process.stderr.write(`[pansou-cli] Fatal: ${redactString(err instanceof Error ? err.message : String(err))}\n`);
  process.exit(1);
});
