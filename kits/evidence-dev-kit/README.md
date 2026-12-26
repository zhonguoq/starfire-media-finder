# Evidence-Driven Plugin Dev Kit (`evidence-dev-kit`)

Reusable Google Antigravity (`agy`) development & verification harness for building, auditing, and shipping plugin bundles reliably.

## What This Kit Enforces

- **Always-On Dev Rules (`rules/AGENTS.md`)**: Enforces dev-vs-usage separation, Spec + RTM traceability, test integrity, and zero plaintext secrets.
- **Mechanical Lifecycle Hooks (`hooks.json`)**:
  - `PreToolUse` (`dev-safety-gate.mjs`): Blocks dangerous shell commands (`rm -rf /`, `sudo`, piped `curl | sh`), writes to `.git/` or `~/.ssh`, and plaintext credentials in plugin manifests/configs.
  - `PostToolUse` (`dev-change-tracker.mjs` + `dev-verify-recorder.mjs`): Tracks edits to `src/`, `plugins/`, `kits/`, `tests/`, and `scripts/` and clears the dirty gate only when `npm run verify` succeeds.
  - `Stop` (`dev-stop-review-gate.mjs`): Prevents the agent from concluding a turn with unverified code edits (fires once per turn using `continuationActive` guard).
- **Bundled Read-Only Auditor (`agents/verifier.md`)**: Independent read-only `@verifier` subagent specialized for auditing plugin bundles.
- **Repeatable Review Skill (`skills/evidence-review-loop/SKILL.md`)**: Invoke via `/evidence-review-loop`.

## Reusing in Any New Plugin Bundle Repository

### Option 1: Pull from GitHub into `.agents/plugins/` or `kits/`
```bash
# Validate directly from GitHub
agy plugin validate https://github.com/<owner>/<repo>/tree/main/kits/evidence-dev-kit --strict

# Or scaffold a brand-new plugin bundle repo with one command:
node kits/evidence-dev-kit/scripts/bootstrap-dev-repo.mjs /path/to/my-new-plugin-repo
```

### Option 2: Register via Workspace `.agents/plugins.json`
```json
{
  "entries": [
    {
      "path": "kits",
      "include_only": ["evidence-dev-kit"]
    }
  ]
}
```
