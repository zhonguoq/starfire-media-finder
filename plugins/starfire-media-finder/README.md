# Starfire Media Finder

Self-contained Google Antigravity (`agy`) plugin bundle for natural-language movie, TV, and anime discovery with TMDB/Bangumi normalization, deduplicated PanSou resource aggregation, interactive MCP App cards, and approval-gated 115 / Baidu Netdisk transfers.

## Prerequisites

- Node.js `>= 20.0.0`
- No `npm install` and **no Docker required**: the bundled MCP server (`scripts/mcp-server.mjs`), OS Keychain helper (`scripts/secrets-cli.mjs`), and on-demand PanSou CLI (`scripts/pansou-cli.mjs`) are fully self-contained.

## Built-In On-Demand PanSou CLI

By default (when `PANSOU_BASE_URL` is unset), Starfire lazily downloads the SHA-256-verified platform binary of `fish2018/pansou` from the public `pansou-bin-latest` release into `${PLUGIN_DATA}/bin/`, binds strictly to `127.0.0.1`, inherits system proxy settings, and shuts down when idle:

```bash
node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs status --json
node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs doctor --json
node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs search "沙丘2" --json
node ~/.gemini/config/plugins/starfire-media-finder/scripts/pansou-cli.mjs update
```

## Installation & Removal

```bash
# Install from GitHub (subfolder URL) or local path
agy plugin install https://github.com/<owner>/<repo>/tree/main/plugins/starfire-media-finder

# Toggle on/off without removing configuration
agy plugin disable starfire-media-finder
agy plugin enable starfire-media-finder

# Completely uninstall
agy plugin uninstall starfire-media-finder
```

## Storing Credentials Safely (OS Keychain)

Never put tokens or cookies in `mcp_config.json`. Store credentials in your OS Keychain:

```bash
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs status
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set TMDB_API_KEY
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set BGM_PAT
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set PAN115_ACCESS_TOKEN
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set PAN115_REFRESH_TOKEN
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set BAIDU_BDUSS
node ~/.gemini/config/plugins/starfire-media-finder/scripts/secrets-cli.mjs set BAIDU_STOKEN
```
