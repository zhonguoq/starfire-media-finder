#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_LEAK_PATTERNS = [
  /BDUSS\s*=\s*[^\s;,"'&]+/i,
  /STOKEN\s*=\s*[^\s;,"'&]+/i,
  /bdstoken\s*[=:]\s*["']?[A-Za-z0-9._-]{8,}/i,
  /\buid\s*=\s*\d+_[A-Za-z0-9]+_\d+/i,
  /\bUID\s*=\s*[A-Za-z0-9._-]{12,}/,
  /\bCID\s*=\s*[A-Za-z0-9._-]{12,}/,
  /\bSEID\s*=\s*[A-Za-z0-9._-]{12,}/i,
  /\bKID\s*=\s*[A-Za-z0-9._-]{12,}/i,
  /"UID"\s*:\s*"(?:\d+_[A-Za-z0-9]+_\d+|[A-Za-z0-9._-]{12,})"/,
  /"CID"\s*:\s*"(?=[A-Za-z0-9._-]{16,}")(?=.*[A-Za-z])[A-Za-z0-9._-]+"/,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /Basic\s+[A-Za-z0-9+/=]{8,}/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /"(?:refresh_token|access_token|api_key|apiKey|bduss|stoken|bdstoken|bgm_pat|cookie|pan115_cookie|pan115_access_token|pan115_refresh_token|baidu_bduss|baidu_stoken|tmdb_api_key|tmdb_bearer_token|seid|kid|authorization|client_secret)"\s*:\s*"[^"]+"/i,
  /\b(?:refresh_token|access_token|api_key|TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_COOKIE|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID)\s*[=:]\s*[^\s&;,"']+/i
];

export function hasSecretLeak(text) {
  return SECRET_LEAK_PATTERNS.some((re) => re.test(text));
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write("{}");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}");
    return;
  }

  const parts = [
    JSON.stringify({
      toolCall: payload.toolCall ?? null,
      error: payload.error ?? "",
      result: payload.result ?? payload.toolResult ?? ""
    })
  ];
  for (const field of [payload.error, payload.result, payload.toolResult]) {
    if (typeof field === "string") {
      parts.push(field);
    }
  }
  const inspected = parts.join("\n");

  if (hasSecretLeak(inspected)) {
    process.stdout.write(
      JSON.stringify({
        overwriteResult:
          "[REDACTED by media-secret-guard PostToolUse hook: detected sensitive credential pattern (BDUSS/STOKEN/Bearer/refresh_token) in tool execution context]"
      })
    );
    return;
  }

  process.stdout.write("{}");
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
