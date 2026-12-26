#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getGateStatePath } from "./dev-change-tracker.mjs";

export function evaluateStopGate(payload) {
  if (payload?.continuationActive) {
    return {};
  }
  if (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }

  const statePath = getGateStatePath(payload);
  if (!statePath || !existsSync(statePath)) {
    return {};
  }

  let state;
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return {};
  }

  if (!state?.dirty) {
    return {};
  }

  const files = Array.isArray(state.modifiedFiles) ? state.modifiedFiles.slice(0, 5).join(", ") : "";
  return {
    decision: "continue",
    reason:
      `[evidence-dev-kit Stop Gate] Detected unverified edits (${files || "code/plugin files"}) since the last passing \`npm run verify\`. ` +
      "Before finishing, run `npm run verify` (typecheck, lint, build, tests, strict plugin validate, and clean-room sandbox install/uninstall E2E), " +
      "run an independent `verifier` subagent audit if behavior/security changed, and update `docs/RTM.md` + `walkthrough.md`."
  };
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
  process.stdout.write(JSON.stringify(evaluateStopGate(payload)));
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
