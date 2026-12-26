---
name: evidence-review-loop
description: >-
  Run the full Evidence-Driven Plugin Bundle Review Loop: Spec/RTM check, static/unit/contract
  verification, clean-room sandbox install/test/uninstall verification, independent @verifier
  subagent audit, and walkthrough.md evidence update.
  Use whenever modifying, refactoring, or preparing to release an Antigravity plugin bundle.
---

# Evidence-Driven Review Loop (`/evidence-review-loop`)

Follow this repeatable 5-stage verification workflow for every meaningful change in a plugin bundle repository:

## Stage 1: Spec & RTM Alignment
1. Read `docs/SPEC.md` and `docs/RTM.md`.
2. Confirm every new behavior or fix maps to an existing or newly added `REQ-ID`.

## Stage 2: Automated Verification Pipeline
1. Run `npm run verify` (typecheck, lint, self-contained plugin build, unit/contract/hook/MCP tests, strict `agy plugin validate --strict`, and clean-room sandbox install/test/uninstall E2E).
2. If any test fails, fix the root cause in implementation — never weaken assertions.

## Stage 3: Clean-Room Sandbox Distribution Check
1. Confirm `scripts/sandbox-e2e.mjs` tested installation into an isolated temporary `HOME` and executed the installed plugin from an isolated consumer directory outside the dev repo.
2. When preparing a release, run `npm run pack:plugin` to build and strictly validate `.zip` distribution bundles.

## Stage 4: Independent `@verifier` Cross-Audit
1. Invoke the bundled read-only `verifier` subagent (`invoke_subagent` with the `verifier` role/prompt) to independently audit tests, security/SSRF boundaries, hook schemas, and bundle self-containment.
2. Address every concrete finding, add regression tests, and re-run `npm run verify`.

## Stage 5: Evidence Package & RTM Promotion
1. If UI/HTML cards changed, capture and inspect desktop + mobile screenshots with zero console errors.
2. Update `docs/RTM.md` (`Covered` -> `Proven`) and `walkthrough.md` with exact commands, pass/fail counts, audit fixes, and clickable file links.
