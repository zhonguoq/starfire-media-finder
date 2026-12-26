# Starfire Media Finder — Technical Specification & ADR

> Derived from the Gemini Deep Research report (*Agy 智能搜影助手开发研究*) and designed for Google Antigravity (`agy` CLI v1.6.4 / Antigravity App).

## 1. Product Goal

Provide a toggleable, zero-global-pollution **Antigravity Plugin Bundle** (`media-finder`) that transforms natural-language movie/TV/anime/media requests into:
1. **Normalized Metadata** (TMDB v3 + Bangumi v0 + optional disabled-by-default custom provider)
2. **Deduplicated, Filtered, Risk-Checked Resource Candidates** (PanSou / multi-source aggregator + pluggable providers)
3. **Dual-Mode Presentation**:
   - **Antigravity App**: Interactive MCP App (`ui://media-finder/results-card.html`, `io.modelcontextprotocol/ui`) with poster, metadata badges, risk tags, one-click transfer buttons, and copyable fallback cards.
   - **Antigravity CLI (`agy`)**: Clean numbered Markdown table plus a concise candidate link/code reference index and `candidateIndex`/`candidateId` support on all write tools (`save_115_share_link`, `add_115_offline_task`, `transfer_to_baidu`) so direct replies like `"转存 1 到 115"` execute in one turn even if the MCP worker restarts.
4. **Safe Cloud Transfer / Offline Download & Zero-Friction 115 QR Login**:
   - **115 Local & Remote Mobile QR-Code Login (`start_115_qr_login`)**: Spins up an ephemeral loopback-only (`127.0.0.1`) webpage with an inline SVG + PNG-saveable QR code and live scan-status polling, supporting both **Zero-AppID Cookie QR Login** (default, selectable terminal such as `alipaymini`/`wechatmini`/`tv`/`qandroid`/`web`) and **Official Open API PKCE QR Login** (when `PAN115_CLIENT_ID` is configured). Supports optional `remoteAccess: "tunnel"` via an ephemeral HTTPS Quick Tunnel (`cloudflared` `*.trycloudflare.com` with automatic failover to built-in `ssh` `localhost.run` `*.app.lhr.life` when Cloudflare rate-limits with HTTP 429) with a streamlined 2-step mobile flow (save/long-press PNG QR + `oof.disk://scan`), strict `Host`/`Origin` allowlisting, and automatic tunnel + server destruction on completion, cancel, or 5-minute TTL. Writes credentials directly into macOS Keychain (`PAN115_COOKIE` or `PAN115_ACCESS_TOKEN`/`PAN115_REFRESH_TOKEN`) without ever exposing secrets to the browser JSON, tunnel, logs, or LLM context.
   - **115 Share Transfer, Read-Only Liveness Enrichment & Dual-Channel Offline Download**: Supports direct 115 share link saving (`save_115_share_link` via `webapi.115.com/share/snap` + `/share/receive`), cross-domain `share_code` deduplication (`115.com`/`115cdn.com`/`anxia.com`), bounded read-only `/share/snap` liveness/title/size enrichment during search when `PAN115_COOKIE` is configured (filtering canceled `4100010` links automatically), offline download submission (`add_115_offline_task` via Official Open API with auto-refresh or Web Cookie fallback), and offline task listing (`list_115_offline_tasks`), with `40140116` re-auth guidance and 2-Refresh-Token awareness.
   - **Baidu Netdisk** share transfer adapter with automatic `<= 500` file batch splitting (non-VIP limit) and graceful degradation to a copyable `URL + extract code` card on captcha/risk control.

## 2. Architecture Decisions (ADR)

### ADR-01: Strict Dev-vs-Usage Separation & Self-Contained Plugin Distribution
- **Decision**: Keep the distributable consumer plugin bundle at `plugins/starfire-media-finder/` (NEVER under `.agents/plugins/` of this development repo). Compile `src/index.ts` and `src/cli/secrets.ts` via `esbuild` into zero-`node_modules` single-file ESM scripts (`plugins/starfire-media-finder/scripts/mcp-server.mjs` and `scripts/secrets-cli.mjs`) referenced via `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`.
- **Rationale**: Opening this development repository in `agy` activates ONLY the development/review harness (`kits/evidence-dev-kit/` via `.agents/plugins.json`), preventing accidental consumer plugin activation during development while enabling end-users to install/uninstall `starfire-media-finder` anywhere via GitHub subfolder URL, `.zip` release, or local directory with zero `npm install`.

### ADR-05: Reusable Evidence-Driven Development Mode & Clean-Room Sandbox E2E
- **Decision**: Package the development & review guardrails (always-on dev rules, `PreToolUse` safety gate, `PostToolUse` edit/verify trackers, `Stop` unverified-edits gate, bundled read-only `verifier` subagent, `/evidence-review-loop` skill, and repo bootstrapper) as a standalone reusable Antigravity plugin at `kits/evidence-dev-kit/`. Pair it with a clean-room sandbox lifecycle script (`scripts/sandbox-e2e.mjs`) that installs the built plugin into a fresh isolated `HOME`, deletes the staging source, executes the installed MCP server/CLI/hooks from an empty consumer workspace, tests `disable`/`enable`, and verifies clean `uninstall`.
- **Rationale**: Crystallizes the evidence-driven workflow mechanically into the dev workspace and allows any future plugin bundle repository to pull and reuse the identical verification harness in one command.

### ADR-06: Zero-Restart Developer Mode (Hot-Reloading Stdio MCP Proxy + Dev Sandbox)
- **Decision**: Provide a dedicated developer workflow (`npm run dev` + `npm run dev:agy` + `npm run dev:try`) backed by:
  1. `scripts/dev-watch.mjs`: Runs `esbuild` incremental watch mode (`~30ms` rebuilds into `plugins/starfire-media-finder/scripts/`) and maintains an isolated dev-consumer workspace (`<os.tmpdir()>/starfire-dev-sandbox/consumer-workspace/dev-plugins/starfire-media-finder/`, registered via `.agents/plugins.json` with a real `git init` repository root and real synced files — zero symlinks) plus a dev `mcp_config.json` targeting the hot-reload proxy.
  2. `scripts/dev-mcp-proxy.mjs`: Keeps a single persistent `stdio` MCP connection open to a running `agy` CLI session while hot-swapping the underlying `mcp-server.mjs` worker process whenever the bundle changes on disk. Transparently replays the cached MCP `initialize` + `notifications/initialized` handshake to each fresh worker, emits `notifications/tools/list_changed` and `notifications/resources/list_changed` to `agy`, and surfaces compile/startup errors gracefully without dropping the MCP session.
- **Rationale**: Allows instant feedback inside an already-running `agy` CLI terminal with zero CLI restarts, zero `/mcp` reconnects, and zero pollution of the dev repo or global `~/.gemini/config/`.

### ADR-02: Runtime Stack — TypeScript + Node.js (ESM)
- **Decision**: Implement the MCP Server and MCP App in TypeScript running on Node.js (`>= 20`), built with `tsc` and tested with `vitest`.
- **Rationale**: First-class support for `@modelcontextprotocol/sdk` and MCP Apps (`io.modelcontextprotocol/ui`), strict static typing (`tsc --noEmit`), and fast local `stdio` startup.

### ADR-03: Four-Layer Credential & Execution Security
1. **OS Keychain Secret Broker**: Secrets (`TMDB_API_KEY`, `BGM_PAT`, `BAIDU_BDUSS`, `BAIDU_STOKEN`, `PAN115_COOKIE`, `PAN115_REFRESH_TOKEN`, `PAN115_ACCESS_TOKEN`, `PAN115_CLIENT_ID`) are read at runtime from macOS Keychain (`security find-generic-password`), with explicit env-var fallback for tests/CI. Never stored in `mcp_config.json` or logs.
2. **Write-Tool Permission Gate**: `hooks.json` registers a `PreToolUse` hook matching `.*(transfer_to_baidu|add_115_offline_task|save_115_share_link).*` returning `{"decision": "force_ask", ...}` so write operations always require explicit human approval.
3. **Output & Hook Redaction**: Both an in-process MCP response/error redactor AND a `PostToolUse` hook scrub any accidental `BDUSS=`, `STOKEN=`, `UID=`/`CID=`/`SEID=`/`KID=` 115 cookies, `Bearer `, `refresh_token`, `access_token`, or `api_key` patterns.
4. **Outbound SSRF Guard & Loopback/Tunnel Auth Isolation**: Outbound HTTP fetches validate hostnames against an allowlist and block loopback/private/link-local/cloud-metadata IPs unless explicitly allowed for a local self-hosted PanSou instance. Ephemeral QR-login HTTP servers bind strictly to `127.0.0.1`, enforce a per-session random 48-hex CSRF/auth token (header-only `X-Starfire-Token` on `/api/*`), strict loopback or active `*.trycloudflare.com` `Origin`/`Host` validation, never return credentials in HTTP responses or over the tunnel, and auto-destroy both the HTTP server and any `cloudflared` tunnel process after completion, cancel, or 5-minute TTL.

### ADR-04: Realistic Boundaries & Graceful Degradation
- **115 Open API**: Primary channel; handles error code `40140116` with actionable instructions (`115.com/?mode=device_manage` + re-auth flow) and warns about the max-2 active Refresh Tokens per account/app limit.
- **Baidu Netdisk**: Official OpenAPI lacks generic third-party share transfer; Web adapter handles `bdstoken` lookup, splits transfers exceeding 500 items into sequential batches, flags size limits (4GB free / 20GB VIP), and immediately degrades on captcha/risk control (`errno` captcha/verify) to a fallback card with copyable link + password without aggressive retries.
- **Adult / Niche Providers**: No authoritative open metadata API or automated magnet malware scanner exists; exposed only as an opt-in pluggable adapter (disabled by default) with explicit domain isolation and human visual confirmation before triggering offline downloads.

## 3. MCP Tools & Resources Exposed

| Name | Type | Safety Level | Purpose |
| :--- | :--- | :--- | :--- |
| `resolve_media_metadata` | Tool (Read) | Read-only | Parse natural-language query & normalize via TMDB / Bangumi (cached, custom UA) |
| `search_media_resources` | Tool (Read) | Read-only | Query PanSou / pluggable providers, deduplicate, score, flag risks, return Markdown + MCP App UI metadata |
| `start_115_qr_login` | Tool (Auth Setup) | Localhost QR UI | Start ephemeral `127.0.0.1` QR login webpage (Cookie or Open API PKCE) & save credential directly to Keychain |
| `check_115_qr_login` | Tool (Read) | Read-only | Check active 115 QR login session status & masked Keychain readiness (never returns secrets) |
| `save_115_share_link` | Tool (Write) | `force_ask` | Inspect (`/share/snap`) and save a `115.com/s/...` / `115cdn.com/s/...` share link to user's 115 drive (`/share/receive`) |
| `add_115_offline_task` | Tool (Write) | `force_ask` | Submit magnet / supported URI to 115 offline download (Open API with auto-refresh or Web Cookie fallback) |
| `list_115_offline_tasks` | Tool (Read) | Read-only | List recent 115 offline download tasks and progress |
| `transfer_to_baidu` | Tool (Write) | `force_ask` | Transfer Baidu share link with auto 500-item batching & risk-control fallback |
| `check_adapter_status` | Tool (Read) | Read-only | Report configured Keychain entries (masked boolean status only, never values) and provider readiness |
| `ui://media-finder/results-card.html` | Resource (MCP App) | Read-only UI | Interactive HTML card (`text/html;profile=mcp-app`) for Antigravity App |
