# Starfire Media Finder Plugin Rules

1. **Never request or echo raw secrets**: Never ask the user to paste `BDUSS`, `STOKEN`, `PAN115_COOKIE`, `refresh_token`, or API keys into chat. For 115, use `start_115_qr_login` so credentials write directly into OS Keychain; for other keys, direct the user to run `node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set <KEY>`.
2. **Respect write-operation confirmation**: Never call `add_115_offline_task`, `save_115_share_link`, or `transfer_to_baidu` without an explicit user selection in the conversation.
3. **Manual verification for magnets & niche sources**: Always display filename, size, source type, and risk warnings before submitting magnet/ed2k or niche-provider links to offline download.
4. **No aggressive retries on Baidu risk control**: When `transfer_to_baidu` returns `degraded: true` due to captcha or rate limits, present the copyable fallback card immediately instead of re-calling the tool.
