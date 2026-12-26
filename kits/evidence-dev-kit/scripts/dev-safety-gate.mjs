#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RM_RECURSIVE_FORCE_PREFIX =
  /\brm\s+(?:(?:-[^\s]*r[^\s]*f[^\s]*|-[^\s]*f[^\s]*r[^\s]*|(?:--recursive|-r)\s+(?:--force|-f)|(?:--force|-f)\s+(?:--recursive|-r))(?:\s+-[^\s]+)*)\s+/i;

const DESTRUCTIVE_RM_TARGETS =
  /(?:^|\s)(?:\/(?:\*|\s|$)|~\/?(?:\*|\s|$)|\/Users\/[^/\s]+\/?(?:\*|\s|$)|\$HOME\/?(?:\*|\s|$)|"\$HOME\/?"|\$\{HOME\}\/?(?:\*|\s|$))/;

const DANGEROUS_COMMAND_PATTERNS = [
  {
    name: "sudo_elevation",
    pattern: /(?:^|[;&|]\s*)sudo\s+/i,
    reason: "Blocked sudo privilege escalation in plugin development workspace."
  },
  {
    name: "remote_pipe_shell",
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
    reason: "Blocked piping remote download directly into a shell."
  }
];

const PROTECTED_WRITE_PATHS = [/(?:^|\/)\.git(?:\/|$)/, /(?:^|\/)\.ssh(?:\/|$)/];

const SENSITIVE_CONFIG_FILES = /(?:plugin\.json|mcp_config\.json|hooks\.json|\.env\.example)$/i;

const SECRET_PATTERNS = [
  /BDUSS\s*=\s*[^\s;,"'&]+/i,
  /STOKEN\s*=\s*[^\s;,"'&]+/i,
  /bdstoken\s*[=:]\s*["']?[A-Za-z0-9._-]{8,}/i,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /"(?:refresh_token|access_token|api_key|apiKey|bduss|stoken|bdstoken|bgm_pat|client_secret)"\s*:\s*"(?!\[REDACTED\])[^"]{6,}"/i,
  /^\s*(?:export\s+)?(?:TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET)\s*=\s*(?!\s*(?:#|$))(?!"")[^\s#]{4,}/im
];

function isDestructiveRmCommand(cmd) {
  const match = RM_RECURSIVE_FORCE_PREFIX.exec(cmd);
  if (!match) return false;
  const remainder = cmd.slice(match.index + match[0].length);
  const commandSegment = remainder.split(/[;&|\n]/)[0] ?? "";
  return DESTRUCTIVE_RM_TARGETS.test(commandSegment);
}

function collectStringLeaves(value, acc = []) {
  if (typeof value === "string") {
    acc.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, acc);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStringLeaves(v, acc);
  }
  return acc;
}

const FILE_EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content"
]);

export function evaluatePreToolUse(payload) {
  const toolName = String(payload?.toolCall?.name ?? "");
  const args = payload?.toolCall?.args ?? {};

  if (toolName === "run_command") {
    const cmd = String(args.CommandLine ?? args.command ?? "");
    if (isDestructiveRmCommand(cmd)) {
      return {
        decision: "deny",
        reason: "[evidence-dev-kit] Blocked destructive recursive deletion targeting root or home directory."
      };
    }
    for (const rule of DANGEROUS_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return { decision: "deny", reason: `[evidence-dev-kit] ${rule.reason}` };
      }
    }
    return { decision: "allow" };
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const filePath = String(args.Path ?? args.path ?? args.TargetFile ?? "");
    for (const re of PROTECTED_WRITE_PATHS) {
      if (re.test(filePath)) {
        return {
          decision: "deny",
          reason: `[evidence-dev-kit] Blocked direct modification of protected path: ${filePath}`
        };
      }
    }

    if (SENSITIVE_CONFIG_FILES.test(filePath)) {
      const candidateTexts = collectStringLeaves([
        args.Content,
        args.CodeContent,
        args.Replacement,
        args.ReplacementContent,
        args.Edits,
        args.ReplacementChunks
      ]);
      const joined = candidateTexts.join("\n");
      for (const secretRe of SECRET_PATTERNS) {
        if (secretRe.test(joined)) {
          return {
            decision: "deny",
            reason: `[evidence-dev-kit] Blocked writing plaintext credential pattern into ${filePath}. Use OS Keychain instead.`
          };
        }
      }
    }
  }

  return { decision: "allow" };
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }
  process.stdout.write(JSON.stringify(evaluatePreToolUse(payload)));
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
