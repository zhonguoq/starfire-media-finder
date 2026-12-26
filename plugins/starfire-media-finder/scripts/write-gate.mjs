#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_PATTERNS = [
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
  /"(?:bduss|stoken|bdstoken|cookie|pan115_cookie|pan115_access_token|pan115_refresh_token|baidu_bduss|baidu_stoken|tmdb_api_key|tmdb_bearer_token|seid|kid|authorization|refresh_token|access_token|api_key|apiKey|bgm_pat|client_secret)"\s*:\s*"[^"]+"/i,
  /\b(?:refresh_token|access_token|api_key|TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_COOKIE|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID)\s*[=:]\s*[^\s&;,"']+/i
];

export function hasPlaintextSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write(
      JSON.stringify({
        decision: "force_ask",
        reason: "External cloud transfer requires explicit user confirmation."
      })
    );
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(
      JSON.stringify({
        decision: "force_ask",
        reason: "Malformed hook payload; requiring explicit confirmation."
      })
    );
    return;
  }

  const toolName = payload?.toolCall?.name ?? "unknown";
  const argsObj = payload?.toolCall?.args ?? {};
  const rawStrings = [];
  const collectStrings = (val) => {
    if (typeof val === "string") rawStrings.push(val);
    else if (Array.isArray(val)) val.forEach(collectStrings);
    else if (val && typeof val === "object") Object.values(val).forEach(collectStrings);
  };
  collectStrings(argsObj);
  const serializedArgs = [JSON.stringify(argsObj), ...rawStrings].join("\n");

  if (hasPlaintextSecret(serializedArgs)) {
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `Blocked ${toolName}: plaintext credentials must never be passed in tool arguments. Store secrets in OS Keychain instead.`
      })
    );
    return;
  }

  process.stdout.write(
    JSON.stringify({
      decision: "force_ask",
      reason: `Confirm external cloud write operation (${toolName}) before submitting to 115 or Baidu Netdisk.`
    })
  );
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
