#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, "..");

function main() {
  const targetArg = process.argv[2];
  if (!targetArg || targetArg === "--help" || targetArg === "-h") {
    console.log(
      [
        "Evidence-Driven Plugin Dev Kit — Repository Bootstrapper",
        "",
        "Usage:",
        "  node bootstrap-dev-repo.mjs <target-repo-dir>",
        "",
        "Copies kits/evidence-dev-kit into <target-repo-dir>/kits/evidence-dev-kit,",
        "registers it via <target-repo-dir>/.agents/plugins.json, and creates starter",
        "docs/SPEC.md & docs/RTM.md if missing."
      ].join("\n")
    );
    return;
  }

  const targetRoot = resolve(process.cwd(), targetArg);
  const destKit = resolve(targetRoot, "kits/evidence-dev-kit");
  const agentsDir = resolve(targetRoot, ".agents");
  const docsDir = resolve(targetRoot, "docs");

  mkdirSync(destKit, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(docsDir, { recursive: true });

  if (realpathSync(kitRoot) !== realpathSync(destKit)) {
    cpSync(kitRoot, destKit, { recursive: true, force: true });
  }

  const pluginsJsonPath = resolve(agentsDir, "plugins.json");
  if (!existsSync(pluginsJsonPath)) {
    writeFileSync(
      pluginsJsonPath,
      JSON.stringify(
        {
          entries: [{ path: "kits", include_only: ["evidence-dev-kit"] }]
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  const specPath = resolve(docsDir, "SPEC.md");
  if (!existsSync(specPath)) {
    writeFileSync(
      specPath,
      "# Plugin Bundle Specification & ADR\n\n## 1. Goal\n\n## 2. Architecture Decisions\n\n## 3. Security & Isolation Boundaries\n",
      "utf8"
    );
  }

  const rtmPath = resolve(docsDir, "RTM.md");
  if (!existsSync(rtmPath)) {
    writeFileSync(
      rtmPath,
      "# Requirements Traceability Matrix (RTM)\n\n| REQ-ID | Description | Acceptance Criteria | Linked Tests | Evidence | Status |\n| :--- | :--- | :--- | :--- | :--- | :---: |\n| `REQ-01` | Core capability | Observable outcome | `tests/...` | `walkthrough.md` | Planned |\n",
      "utf8"
    );
  }

  console.log(`[evidence-dev-kit] Bootstrapped evidence-driven dev mode in ${targetRoot}`);
}

main();
