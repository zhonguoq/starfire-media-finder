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

1. **Semantic Intent Parsing & Multi-Engine Concurrent Recall (Read-Only)**:
   - Before calling `search_media_resources`, **YOU (the Main Agent)** parse the user's natural-language request semantically and extract structured parameters:
     - `canonicalTitle` (official Chinese/English title), `aliases` (short names, original English/romaji title — helps direct magnet engines like Knaben/ApiBay/Nyaa find Western shows & anime)
     - `mediaType`, `year`, `season` (single season), OR `seasonFrom`/`seasonTo` (multi-season range), `episodeFrom`/`episodeTo` (incremental catch-up), `preferredResolution`
     - **`sourceFilter`**: When the user states they only use 115 (or have no Baidu/Quark), pass `sourceFilter: ["pan115", "magnet", "ed2k"]` so PanSou focuses on 115-compatible channels (`cloud_types`) and skips non-matching sources.
     - **`searchKeywords` (2–5 keywords for multi-season / multi-alias concurrent recall)**: e.g., for `"我想看Re:从零开始的异世界生活 第一季到第四季"`, pass `["Re:从零开始的异世界生活 第一季", "Re:从零开始的异世界生活 第二季", "Re:从零开始的异世界生活 第三季", "Re:从零开始的异世界生活 第四季", "Re:从零开始的异世界生活 OVA"]`. For Western multi-season shows (e.g., `"盖比的娃娃屋第一到第八季"`), include both Chinese & English titles (e.g., `["盖比的娃娃屋", "Gabbys Dollhouse"]`) alongside `seasonFrom: 1, seasonTo: 8`.
   - Call `search_media_resources` with those structured params. Starfire automatically enriches TMDB `imdbId` and queries built-in PanSou **plus** zero-Docker direct magnet/anime providers (`Knaben`, `ApiBay`, `EZTV`, `Nyaa`, `Mikan`) concurrently with multi-season round-robin diversity and low-hit fallback recall. After results return, **carefully inspect every candidate's `title`, `seeders`, top-level `fileNames` preview, `inferredSeasons`, `seasonConfidence`, `providerStats`, and `rememberedFolders`** before proposing directory routing:
     - Do **not** blindly trust regex grouping when `seasonConfidence` is `"inferred_default"` or `"ambiguous"`; verify actual subtitle/season wording inside `title` and `fileNames` (e.g., anime subtitle-only seasons like `"冰结之绊"`, `"王选篇"`, `"袭击篇"` or `"第二期"`).
     - Default directory convention for OVA / SP / OAD / 剧场版 / 番外 / 总集篇 is **`/<剧名>/Specials`** (`seasonNumber: 0`, `folderKind: "specials"`), matching Plex / Emby / Jellyfin / Infuse.
   - If the title is ambiguous or the user only wants metadata/aliases first, call `resolve_media_metadata`.
   - Never fabricate links, extract codes, or magnet hashes; present only tool-returned candidates.

2. **Present Dual-Mode Results, Official Poster Image & Interactive Buttons (`ask_question`)**:
   - In **Antigravity App (Desktop & Mobile)**, the MCP App card (`ui://media-finder/results-card.html`) renders automatically with a preloaded Base64 poster, Season Pack cards, and one-click transfer buttons.
   - In **Antigravity Mobile App / CLI (`agy`)**, **always preserve and render the official poster Markdown image `![<片名>](<posterUrl>)` at the top of your reply** whenever `search_media_resources` or `resolve_media_metadata` returns a `posterUrl` (do NOT strip the poster image from your summary!), followed by the concise Markdown table (including the **📺 按季整理与一键打包方案** table when `seasonGroups` is non-empty), AND **immediately invoke `ask_question`** (`is_multi_select: true`) so the user can tap clickable buttons with zero manual typing:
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
     - **Season Pack & Explicit `seasonPlans` Same-Folder Transfer (TV/Anime/Specials — Preferred)**: Prefer calling `save_115_season_pack` with explicit **`seasonPlans`** whenever routing multi-season shows, subtitle-only seasons, OVA/SP/剧场版, or ambiguous candidates so the verified directory plan is executed verbatim:
       - Example: `{ seasonPlans: [{ seasonNumber: 1, folderKind: "season", folderPath: "/Re：从零开始的异世界生活/Season 01", candidateIndices: [1] }, { seasonNumber: 3, folderKind: "season", folderPath: "/Re：从零开始的异世界生活/Season 03", candidateIndices: [4] }, { seasonNumber: 0, folderKind: "specials", folderPath: "/Re：从零开始的异世界生活/Specials", candidateIndices: [5] }] }`.
       - Reuse `existingTargetCid` from `rememberedFolders` **only** for the exact matching `seasonNumber` + `folderKind` (never pass Season 01's CID for Season 2/3/4 or Specials).
       - For straightforward regex-verified packs, `{ packId: "season-01" }` or `{ packIds: ["season-01", "season-02", "season-04"] }` also remain supported.
       - Never pass multiple different seasons under a single `Season 01` `folderPath` or `existingTargetCid`.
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
