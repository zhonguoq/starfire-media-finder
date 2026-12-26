#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TRACKED_PATH_PATTERN = /(?:^|\/)(?:src|plugins|kits|tests|scripts)\//;

export function getGateStatePath(payload) {
  const artifactDir = payload?.artifactDirectoryPath;
  if (!artifactDir || typeof artifactDir !== "string") {
    return null;
  }
  return join(artifactDir, "scratch", ".evidence_dev_gate.json");
}

export function recordEditEvent(payload) {
  if (payload?.error) return false;
  const args = payload?.toolCall?.args ?? {};
  const targetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "");
  if (!targetPath || !TRACKED_PATH_PATTERN.test(targetPath)) {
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

  const files = new Set(Array.isArray(state.modifiedFiles) ? state.modifiedFiles : []);
  files.add(targetPath);

  const nextState = {
    ...state,
    conversationId: payload?.conversationId ?? state.conversationId ?? null,
    dirty: true,
    modifiedFiles: Array.from(files),
    lastEditedAt: new Date().toISOString()
  };

  writeFileSync(statePath, JSON.stringify(nextState, null, 2), "utf8");
  return true;
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) {
    try {
      recordEditEvent(JSON.parse(raw));
    } catch {
      // Fail open on hook parsing error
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
