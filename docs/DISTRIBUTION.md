# Distribution, Sandbox Testing & Reusable Dev Mode Guide

## 1. Repository Architecture (Dev vs. Usage Separation)

This repository is strictly a **plugin bundle development workspace** — opening it in `agy` activates ONLY the development/review harness (`evidence-dev-kit`), **never** the `starfire-media-finder` consumer plugin itself.

```text
media-seacher-starfire/
├── .agents/
│   └── plugins.json                    # Activates ONLY kits/evidence-dev-kit in this dev repo
├── kits/
│   └── evidence-dev-kit/               # Reusable agy dev & review mode plugin (pullable into future repos!)
│       ├── plugin.json
│       ├── hooks.json                  # PreToolUse safety gate + PostToolUse tracker + Stop review gate
│       ├── rules/AGENTS.md             # Always-on Spec/RTM/Sandbox/Audit dev rules
│       ├── agents/verifier.md          # Bundled read-only @verifier auditor subagent
│       ├── skills/evidence-review-loop/SKILL.md
│       └── scripts/                    # Hook scripts + bootstrap-dev-repo.mjs
├── plugins/
│   └── starfire-media-finder/          # Self-contained distributable plugin (zero node_modules!)
│       ├── plugin.json
│       ├── README.md
│       ├── assets/logo.svg
│       ├── mcp_config.json             # Uses ${PLUGIN_ROOT}/scripts/mcp-server.mjs & ${PLUGIN_DATA}
│       ├── hooks.json
│       ├── rules/AGENTS.md
│       ├── skills/media-find/SKILL.md
│       └── scripts/                    # Bundled mcp-server.mjs, secrets-cli.mjs, write-gate.mjs, secret-guard.mjs
├── src/                                # TypeScript source code
├── tests/                              # Vitest unit, contract, hook, dev-kit & MCP integration tests
├── scripts/
│   ├── build-plugin.mjs                # esbuild self-contained single-file bundler
│   ├── pack-plugin.mjs                 # Builds & strictly validates .zip release bundles
│   └── sandbox-e2e.mjs                 # Clean-room isolated-HOME install -> test -> toggle -> uninstall E2E
└── docs/
    ├── SPEC.md
    ├── RTM.md
    └── DISTRIBUTION.md
```

---

## 2. Installing & Uninstalling `starfire-media-finder` Anywhere

Because `plugins/starfire-media-finder/scripts/mcp-server.mjs` and `scripts/secrets-cli.mjs` are bundled into self-contained ESM files with zero `node_modules` dependency, anyone with Node.js `>= 20` and `agy` can install and uninstall cleanly:

### From GitHub (Subfolder URL)
```bash
# Validate before installing
agy plugin validate https://github.com/zhonguoq/starfire-media-finder/tree/main/plugins/starfire-media-finder --strict

# Install directly from GitHub
agy plugin install https://github.com/zhonguoq/starfire-media-finder/tree/main/plugins/starfire-media-finder
```

### From GitHub Release `.zip` or Local Checkout
```bash
# Build zip artifacts locally
npm run pack:plugin

# Install from local plugin directory
agy plugin install ./plugins/starfire-media-finder
```

### Toggle & Uninstall
```bash
agy plugin list
agy plugin disable starfire-media-finder
agy plugin enable starfire-media-finder
agy plugin uninstall starfire-media-finder
```

---

## 3. Clean-Room Sandbox E2E Testing (`npm run test:sandbox`)

Never test your plugin by polluting your real `~/.gemini/config/plugins/`. Run:

```bash
npm run test:sandbox
```

`scripts/sandbox-e2e.mjs` automatically creates a fresh temporary directory `/tmp/starfire-clean-sandbox-<id>/` with an isolated `HOME` and empty `consumer-workspace`, then executes:
1. Baseline `agy plugin list --json` -> asserts `[]`
2. Real `agy plugin install` from staged copy -> asserts `starfire-media-finder` registered & enabled
3. **Deletes the install source folder** before running the installed plugin (proving 100% self-containment)
4. Spawns the installed `scripts/mcp-server.mjs` over real `stdio` from the empty `consumer-workspace`, calls `listTools`, `search_media_resources`, `readResource(ui://...)`, `check_adapter_status`, plus installed `secrets-cli.mjs`, `write-gate.mjs`, and `secret-guard.mjs`
5. Toggles `agy plugin disable` -> `agy plugin enable`
6. Runs `agy plugin uninstall` -> asserts `list` is `[]` and installed folder is completely deleted

Pass `--keep` (`node scripts/sandbox-e2e.mjs --keep`) if you want to inspect the sandbox directory afterwards.

---

## 4. Reusing `evidence-dev-kit` in Future Plugin Bundle Repos

Whenever you start developing a brand-new Antigravity plugin bundle in a new repository:

```bash
# Option A: Bootstrap from this checkout in one command
node kits/evidence-dev-kit/scripts/bootstrap-dev-repo.mjs /path/to/new-plugin-repo

# Option B: Pull directly from GitHub into any new repo's kits/ folder
npx degit zhonguoq/starfire-media-finder/kits/evidence-dev-kit kits/evidence-dev-kit
mkdir -p .agents
printf '{\n  "entries": [\n    { "path": "kits", "include_only": ["evidence-dev-kit"] }\n  ]\n}\n' > .agents/plugins.json
```

Opening that new repository in `agy` automatically activates:
- `rules/AGENTS.md` (Spec/RTM/Sandbox/Audit discipline)
- `hooks.json` (`PreToolUse` safety gate, `PostToolUse` edit/verify tracker, `Stop` unverified-edits review gate)
- `agents/verifier.md` (bundled read-only `@verifier` auditor subagent)
- `/evidence-review-loop` skill
