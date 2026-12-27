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

2. **Present Dual-Mode Results & Interactive Buttons (`ask_question`)**:
   - In **Antigravity App**, the MCP App card (`ui://media-finder/results-card.html`) renders automatically alongside Season Pack cards and one-click transfer buttons.
   - In **Antigravity CLI (`agy`) / Mobile**, print the concise Markdown table (including the **📺 按季整理与一键打包方案** table when `seasonGroups` is non-empty) AND **immediately invoke `ask_question`** (`is_multi_select: true`) so the user can tap clickable buttons with zero manual typing:
     - **TV / Anime (`seasonGroups` non-empty)**: List each organized season pack first (e.g., `"一键转存 第 1 季 · E01-E24（拼装 2 条链接 → /剧名/Season 01）[packId: season-01]"`), then optional standalone highlights, plus `"仅查看结果，暂不转存"`.
     - **Movies (`seasonGroups` empty)**: List top 3–5 high-confidence candidates as selectable buttons (showing `#index`, source, resolution/subtitle, size, risk level) plus `"仅查看结果，暂不转存"`.
   - Always surface any `riskReasons` (e.g., magnet links require manual filename/size verification; suspicious extensions are flagged high-risk).

3. **115 QR-Code Login (Auto-Returned Link, No Browser Popup)**:
   - Whenever `save_115_share_link`, `save_115_season_pack`, `add_115_offline_task`, or `list_115_offline_tasks` detects `MISSING_CREDENTIALS`, `COOKIE_EXPIRED`, `INVALID_COOKIE`, or `40140116`, it **automatically starts (or reuses) a QR login session with `openBrowser: false` (never pops a desktop browser)** and returns the clickable QR login URL directly in that same response. Present that URL immediately to the user so they can scan/authorize without typing a second prompt, and retry once they confirm.
   - When the user explicitly asks to log in remotely from their phone or switch to HTTPS tunnel mode, call `start_115_qr_login` with `remoteAccess: "tunnel"` (or pass `remoteAccess: "tunnel"` directly on the 115 tool call). Never ask the user to paste cookies or tokens into chat.

4. **Approval-Gated Cloud Write Operations (Season Packs, Incremental Catch-Up & One-Time Root Folder)**:
   - **Incremental Follow-Up Episodes**: When the user asks for newly aired episodes (e.g., `"第2集之后"`, `"从第3集开始"`, `"3-8集"`), pass `episodeFrom`/`episodeTo` (also parsed automatically from `query`) to `search_media_resources`. If `seasonGroups` shows `reusingExistingFolder: true`, highlight in the `ask_question` button label that files will resume directly into the existing 115 folder without creating duplicates, and forward `packId` (plus `episodeFrom`/`episodeTo` if overridden) to `save_115_season_pack`.
   - **One-Time 115 Default Root Folder Setup**: If any 115 transfer tool returns `code: "NEEDS_DEFAULT_FOLDER_SETUP"` (first transfer ever before a default root is saved), immediately invoke `ask_question` (single-select) presenting the returned `rootFolders` (`name` + `cid`), plus `"新建专属目录（追剧/影视）"` and `"使用 115 网盘根目录 (cid=0)"`. After the user picks once, call `set_115_default_folder` to save permanently, then **immediately re-run the original transfer** so the user never has to ask twice. Never re-ask on subsequent transfers unless the user explicitly asks to change the default folder (e.g., `"修改 115 默认存储目录"`, using `list_115_folders` + `set_115_default_folder`).
   - When the user taps one or more `ask_question` buttons (or replies concisely like `"转存 1 到 115"` or `"整季转存第 1 季"`), invoke the matching write tool directly:
     - **Season Pack Same-Folder Transfer (TV/Anime)**: Call `save_115_season_pack` with `{ packId: "season-01" }` (or explicit `items` + `folderPath` + `existingTargetCid`/`episodeFrom` if restarted) so all links for that season are saved into the exact same 115 directory (e.g., `<defaultRoot>/剧名/Season 01`).
     - **115 Share Link Transfer**: For single `pan115` share candidates, call `save_115_share_link({ candidateIndex, episodeFrom, episodeTo })`.
     - **115 Offline Download**: For `magnet` / `ed2k` / direct URLs, call `add_115_offline_task({ candidateIndex, confirmedManualReview: true })` only after user selection and risk display. Use `list_115_offline_tasks` to inspect progress. If `40140116` is returned, display the returned QR login URL + `115.com/?mode=device_manage` guidance and remind the user of the 2-Refresh-Token limit.
     - **Baidu Netdisk Transfer**: Call `transfer_to_baidu({ candidateIndex })` only after explicit user selection. On captcha/risk control degradation, display the copyable fallback card immediately without retrying.

5. **Credential Diagnostics & Built-In On-Demand PanSou CLI**:
   - Real resource search works **out of the box with zero Docker** via the built-in on-demand PanSou CLI (`scripts/pansou-cli.mjs`): it lazily downloads & SHA-256 verifies the platform binary on first search, listens strictly on `127.0.0.1`, inherits system proxy, and exits cleanly when idle.
   - Standalone CLI commands (usable directly by user or agent when diagnosing/updating search sources):
     - `node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs status --json`
     - `node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs doctor --json`
     - `node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs update`
     - `node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs search "<keyword>" --json`
   - If an adapter reports missing credentials, call `check_adapter_status` to show which OS Keychain entries are configured. For 115, prefer `start_115_qr_login`; for other keys (TMDB/Bangumi/Baidu), guide the user to run `node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set <KEY>`. Never ask the user to paste `BDUSS`, `STOKEN`, `PAN115_COOKIE`, or `refresh_token` directly into chat.
