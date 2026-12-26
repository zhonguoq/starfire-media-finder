---
name: media-find
description: >-
  Search movies, TV shows, documentaries, or anime from natural-language descriptions,
  normalize titles via TMDB/Bangumi, aggregate deduplicated cloud/magnet links, and
  trigger user-approved transfers to 115 offline download or Baidu Netdisk.
  Activate ONLY when the user explicitly asks to find, search, compare, or save
  films, series, anime, or cloud-drive media resources.
  Do NOT activate for software engineering, coding, git operations, debugging,
  documentation search, or general workspace file lookup.
---

# Media Finder Workflow (`/media-find`)

Use this skill to turn natural-language media requests into normalized metadata, vetted candidate lists, and approval-gated cloud transfers.

## Negative Trigger Guard

Do **not** invoke any `media-finder` MCP tool if the user is asking about code, repositories, APIs, system files, or general web search unrelated to finding films, TV series, documentaries, or anime.

## Step-by-Step Procedure

1. **Normalize & Search (Read-Only)**:
   - Call `search_media_resources` with the user's natural-language query (plus optional `mediaType`, `year`, `season`, `preferredResolution`, or `sourceFilter`).
   - If the title is ambiguous or the user only wants metadata/aliases first, call `resolve_media_metadata`.
   - Never fabricate links, extract codes, or magnet hashes; present only tool-returned candidates.

2. **Present Dual-Mode Results**:
   - In **Antigravity App**, the MCP App card (`ui://media-finder/results-card.html`) renders automatically alongside the Markdown summary.
   - In **Antigravity CLI (`agy`)**, display the numbered Markdown table cleanly so the user can reply concisely (e.g., `"推送第 1 项到 115"` or `"转存第 2 项到百度网盘"`).
   - Always surface any `riskReasons` (e.g., magnet links require manual filename/size verification; suspicious extensions are flagged high-risk).

3. **115 QR-Code Login (Local or Remote Mobile HTTPS Webpage)**:
   - When the user asks to log in to 115 or a 115 tool reports `MISSING_CREDENTIALS` / `COOKIE_EXPIRED`, call `start_115_qr_login` (default `mode: "cookie"`, `app: "alipaymini"` so it does not kick out phone/web sessions).
   - If the user says they are away from their Mac / on their phone / need a remote link, pass `remoteAccess: "tunnel"` so Starfire creates an ephemeral HTTPS Quick Tunnel link with 2-step mobile save-PNG + `oof.disk://scan` guidance, auto-destroyed once authorized or timed out.
   - Provide the returned URL, and once the user confirms they completed 115 authorization, call `check_115_qr_login` to verify Keychain storage (`PAN115_COOKIE` or Open API tokens). Never ask the user to paste cookies or tokens into chat.

4. **Approval-Gated Cloud Write Operations (Direct Candidate Reference)**:
   - When the user replies concisely (e.g., `"转存 1 到 115"`, `"推送第 2 项到 115"`, `"转存第 3 项到百度"`), pass `candidateIndex` (e.g., `{ candidateIndex: 1 }`) directly — OR pass the exact `shareUrl`/`urls` + `extractCode` printed in the candidate reference index if the session restarted.
   - **115 Share Link Transfer**: For `pan115` share candidates (`115.com/s/...`, `115cdn.com/s/...`, `anxia.com/s/...`), call `save_115_share_link` (gated by `PreToolUse` confirmation).
   - **115 Offline Download**: For `magnet` / `ed2k` / direct URLs, call `add_115_offline_task` only after the user selects a candidate and confirms any risk notice. Use `list_115_offline_tasks` when the user wants to inspect download progress. If error `40140116` is returned, display the actionable re-auth & `115.com/?mode=device_manage` guidance and remind the user of the 2-Refresh-Token limit.
   - **Baidu Netdisk Transfer**: Call `transfer_to_baidu` only after explicit user selection. If >500 files are passed for a non-VIP account, the adapter splits them automatically. If captcha or risk control triggers degradation, present the copyable link + extract code fallback card immediately without retrying.

5. **Credential Diagnostics**:
   - If an adapter reports missing credentials, call `check_adapter_status` to show which OS Keychain entries are configured. For 115, prefer `start_115_qr_login`; for other keys (TMDB/Bangumi/Baidu), guide the user to run `node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set <KEY>`. Never ask the user to paste `BDUSS`, `STOKEN`, `PAN115_COOKIE`, or `refresh_token` directly into chat.
