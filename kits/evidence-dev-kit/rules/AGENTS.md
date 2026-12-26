# Evidence-Driven Plugin Bundle Development Rules

This workspace is a **plugin bundle development repository**, NOT an end-user usage workspace. Follow these invariants on every change:

1. **Strict Dev-vs-Usage Separation**:
   - Keep distributable plugin bundles in a dedicated package folder (e.g., `plugins/<bundle-name>/`), NEVER under `.agents/plugins/` of the development repo itself.
   - `.agents/` in this repository exists solely to load the development & review harness (`evidence-dev-kit`).

2. **Spec & RTM Before Code**:
   - Every behavioral change must map to a `REQ-ID` in `docs/RTM.md` and remain consistent with `docs/SPEC.md`.
   - Never mark a `REQ-ID` as `Proven` until all linked tests and runtime checks pass on the current build.

3. **Test Integrity Is Non-Negotiable**:
   - Never weaken assertions, skip tests (`.skip`, `xit`, `it.todo`), assert on non-existent JSON keys, or mock away the core invariant under test to make CI green.

4. **Zero Plaintext Secrets**:
   - Never store API keys, cookies (`BDUSS`, `STOKEN`), or OAuth tokens in `plugin.json`, `mcp_config.json`, `hooks.json`, source files, or `.env.example`.

5. **Mandatory 5-Stage Verification Gate Before Claiming Done**:
   - **Stage 1 (Static & Unit/Contract)**: Run `npm run verify` (`typecheck`, `lint`, `build`, `test`, `agy plugin validate --strict`).
   - **Stage 2 (Clean-Room Sandbox Lifecycle)**: Verify installing the built plugin into a brand-new, isolated directory (`HOME` + clean consumer workspace outside this repo), running its installed MCP server & hooks standalone, toggling `disable`/`enable`, and uninstalling cleanly (`npm run test:sandbox`).
   - **Stage 3 (Independent Cross-Audit)**: Invoke the bundled read-only `verifier` subagent to audit tests, security/SSRF boundaries, hook protojson contracts, and RTM completeness. Fix every concrete defect and add regression tests.
   - **Stage 4 (Visual Check if UI Changed)**: Capture and inspect desktop & mobile viewport screenshots with zero console errors.
   - **Stage 5 (Evidence Package)**: Update `docs/RTM.md` and `walkthrough.md` with exact commands, pass/fail counts, audit findings resolved, and artifact links.
