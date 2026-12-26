#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getGateStatePath } from "./dev-change-tracker.mjs";

const MASKED_OR_SPOOFED_PATTERN = /(?:^\s*#|\|\|\s*true\b|;\s*true\b)/i;

export function isGenuineVerifyCommand(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed || MASKED_OR_SPOOFED_PATTERN.test(trimmed)) {
    return false;
  }
  // Split compound shell commands by && or ; and ensure at least one segment directly invokes `npm run verify`
  const segments = trimmed.split(/\s*(?:&&|;)\s*/);
  return segments.some((seg) => /^npm\s+run\s+verify(?:\s|$)/.test(seg.trim()));
}

export function indicatesFailureOrIncomplete(payload) {
  if (payload?.error) return true;
  if (typeof payload?.exitCode === "number" && payload.exitCode !== 0) return true;
  const resultText = String(payload?.result ?? payload?.toolResult ?? "");
  if (!resultText) return false;
  if (/Command exited with code (?!0\b)\d+/i.test(resultText)) return true;
  if (/(?:still running|running as a background task|running in the background)/i.test(resultText)) {
    return true;
  }
  return false;
}

export function recordVerifyEvent(payload) {
  if (indicatesFailureOrIncomplete(payload)) return false;
  const cmd = String(payload?.toolCall?.args?.CommandLine ?? payload?.toolCall?.args?.command ?? "");
  if (!isGenuineVerifyCommand(cmd)) {
    return false;
  }

  const statePath = getGateStatePath(payload);
  if (!statePath) return false;

  mkdirSync(dirname(statePath), { recursive: true });
  let state = { dirty: false, modifiedFiles: [], lastVerifiedAt: null, lastVerifiedCommand: null };
  if (existsSync(statePath)) {
    try {
      state = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      // Reset malformed state
    }
  }

  const nextState = {
    ...state,
    conversationId: payload?.conversationId ?? state.conversationId ?? null,
    dirty: false,
    modifiedFiles: [],
    lastVerifiedAt: new Date().toISOString(),
    lastVerifiedCommand: cmd
  };

  writeFileSync(statePath, JSON.stringify(nextState, null, 2), "utf8");
  return true;
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) {
    try {
      recordVerifyEvent(JSON.parse(raw));
    } catch {
      // Fail open
    }
  }
  process.stdout.write("{}");
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
