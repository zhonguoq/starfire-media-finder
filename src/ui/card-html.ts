import { isAllowedPosterUrl, isValidPosterDataUri } from "../metadata/poster.js";
import type { BaiduTransferResult, SearchAggregationResult } from "../types.js";

export const RESULTS_CARD_RESOURCE_URI = "ui://media-finder/results-card.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface RenderResultsCardOptions {
  posterDataUri?: string;
  posterSourceUrl?: string;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\r?\n/g, " ").trim();
}

function escapeMarkdownAlt(text: string): string {
  return Array.from(text, (ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
    .join("")
    .replace(/[[\]()<>`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100) || "海报";
}

export function formatInlineCode(text: string, maxLen?: number): string {
  let clean = Array.from(text, (ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
    .join("")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLen && clean.length > maxLen) {
    clean = clean.slice(0, maxLen).trim();
  }
  return `\`${clean}\``;
}

export function formatCliMarkdownResults(result: SearchAggregationResult): string {
  const lines: string[] = [];
  const meta = result.metadata;

  if (meta) {
    const yearStr = meta.year ? ` (${meta.year})` : "";
    const ratingStr = meta.rating !== undefined ? ` · ★ ${meta.rating}` : "";
    const safeHeadingTitle = escapeMarkdownCell(meta.title);
    lines.push(`### 🎬 ${safeHeadingTitle}${yearStr}${ratingStr}`);
    const safePosterUrl = isAllowedPosterUrl(meta.posterUrl);
    if (safePosterUrl) {
      lines.push(`\n![${escapeMarkdownAlt(meta.title)}](${safePosterUrl})\n`);
    }
    if (meta.originalTitle && meta.originalTitle !== meta.title) {
      const imdbPart = meta.imdbId ? ` · **IMDB**: \`${meta.imdbId}\`` : "";
      lines.push(`- **原名**: ${meta.originalTitle} · **来源**: \`${meta.provider}\` (\`${meta.externalId}\`)${imdbPart}`);
    } else {
      const imdbPart = meta.imdbId ? ` · **IMDB**: \`${meta.imdbId}\`` : "";
      lines.push(`- **来源**: \`${meta.provider}\` (\`${meta.externalId}\`)${imdbPart}`);
    }
    if (meta.attribution) {
      lines.push(`- *${meta.attribution}*`);
    }
  } else {
    lines.push(`### 🔎 检索结果：${result.intent.cleanedTitle}`);
  }

  if (result.searchedKeywords && result.searchedKeywords.length > 1) {
    lines.push(
      `- **并发检索词 (${result.searchedKeywords.length})**: ${result.searchedKeywords.map((k) => formatInlineCode(k, 80)).join(" · ")}`
    );
  }

  if (result.providerStats && result.providerStats.length > 0) {
    const statText = result.providerStats
      .map((s) => `${formatInlineCode(s.provider, 40)}(${s.rawCount})`)
      .join(" · ");
    lines.push(`- **来源召回**: ${statText}`);
  }

  if (result.rememberedFolders && result.rememberedFolders.length > 0) {
    const folderSummary = result.rememberedFolders
      .map((f) => {
        const label =
          f.folderKind === "specials"
            ? "Specials"
            : f.seasonNumber === 0
              ? "多季合集"
              : `S${String(f.seasonNumber).padStart(2, "0")}`;
        return `${label}: ${formatInlineCode(f.folderPath, 160)} (cid:${formatInlineCode(f.targetCid, 32)})`;
      })
      .join(" · ");
    lines.push(`- **115 已有记忆目录**: ${folderSummary}`);
  }

  if (result.metadataWarnings && result.metadataWarnings.length > 0) {
    const flattened = result.metadataWarnings
      .map((w) => w.replace(/\r?\n/g, " ").trim())
      .filter(Boolean)
      .join("；");
    lines.push(`\n> [!WARNING]\n> 元数据接口提示：${flattened}`);
  }

  if (result.usedDemoMode) {
    lines.push(
      "\n> [!NOTE]\n> 当前启用了演示模式（`STARFIRE_PANSOU_MODE=demo`），以下结果来自内置确定性演示源（`demo-fixture`）。移除该配置即可自动切换至内置按需 PanSou CLI（免 Docker）检索真实网盘与磁力资源。"
    );
  }

  if (result.providerErrors.length > 0) {
    lines.push(
      `\n> [!WARNING]\n> 部分搜索源异常：${result.providerErrors.map((e) => `${e.provider}: ${e.message}`).join("；")}`
    );
  }

  if (result.candidates.length === 0) {
    lines.push(
      `\n未找到符合条件的候选资源（共获取 ${result.totalRawCount} 条，过滤 ${result.filteredOutCount} 条）。建议放宽画质/年份条件或检查 PanSou 服务状态。`
    );
    return lines.join("\n");
  }

  if (result.seasonGroups && result.seasonGroups.length > 0) {
    lines.push("\n#### 📺 按季整理与一键打包方案（统一转存至同一 115 目录）\n");
    lines.push("| 季别 | 集数覆盖 | 拼装链接 | 目标 115 目录 | `packId` |");
    lines.push("| :--- | :--- | :---: | :--- | :--- |");
    for (const pack of result.seasonGroups) {
      const idxList = pack.candidateIndices.map((i) => `#${i}`).join(" + ");
      const modeTag =
        pack.packMode === "complete_pack"
          ? "整季"
          : pack.packMode === "assembled_scattered"
            ? `拼装${pack.candidateIndices.length}条`
            : pack.packMode === "multi_season_bundle"
              ? "多季"
              : "单条";
      const displayPath = pack.displayFolderPath || pack.recommendedFolderPath;
      const reuseBadge = pack.reusingExistingFolder ? " (续传)" : "";
      lines.push(
        `| ${escapeMarkdownCell(pack.seasonLabel)} | ${escapeMarkdownCell(pack.coverageLabel)} | ${escapeMarkdownCell(`${modeTag} (${idxList})`)} | \`${escapeMarkdownCell(displayPath)}\`${reuseBadge} | \`${pack.packId}\` |`
      );
    }
    const packNotes = result.seasonGroups.flatMap((g) =>
      g.notes.map((n) => `- **${g.seasonLabel}**: ${n}`)
    );
    if (packNotes.length > 0) {
      lines.push("");
      lines.push(...packNotes);
    }
  }

  lines.push(
    `\n共聚合 **${result.totalRawCount}** 条原始结果，去重过滤后保留 **${result.candidates.length}** 条高信度候选：\n`
  );
  lines.push("| # | 来源 | 资源标题 | 规格 / 字幕 | 体积 | 风险 | 推荐动作 |");
  lines.push("| :---: | :---: | :--- | :--- | :---: | :---: | :--- |");

  for (const c of result.candidates) {
    const tags = [...c.resolutionTags, ...c.subtitleTags].join(" / ") || "-";
    const sizeText =
      typeof c.seeders === "number" ? `${c.sizeLabel} · 🌱${c.seeders}` : c.sizeLabel;
    const riskBadge =
      c.riskLevel === "high" ? "🔴 高" : c.riskLevel === "medium" ? "🟡 需核对" : "🟢 低";
    const actionLabel =
      c.sourceType === "pan115"
        ? `转存 115 分享${c.extractCode ? ` (码:${c.extractCode})` : ""}`
        : c.recommendedChannel === "115"
          ? `推送 115 离线`
          : c.recommendedChannel === "baidu"
            ? `转存百度${c.extractCode ? ` (码:${c.extractCode})` : ""}`
            : "手动核对";
    lines.push(
      `| ${c.index} | \`${c.sourceType}\` | ${escapeMarkdownCell(c.title)} | ${escapeMarkdownCell(tags)} | ${escapeMarkdownCell(sizeText)} | ${riskBadge} | ${escapeMarkdownCell(actionLabel)} |`
    );
  }

  lines.push("\n**候选引用索引（可直接按编号或链接转存）**：");
  for (const c of result.candidates) {
    const codeSuffix = c.extractCode ? ` · 码: \`${c.extractCode}\`` : "";
    const confSuffix =
      c.seasonConfidence && c.seasonConfidence !== "explicit"
        ? ` · 季数置信: \`${c.seasonConfidence}\``
        : "";
    const filePreview =
      c.fileNames && c.fileNames.length > 0
        ? ` · 目录/文件: ${c.fileNames
            .slice(0, 3)
            .map((n) => formatInlineCode(n, 90))
            .join(", ")}`
        : "";
    const safeUrl = Array.from(c.url, (ch) => (ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127 ? "" : ch)).join("");
    lines.push(
      `- \`#${c.index}\` (\`${c.sourceType}\`, id:\`${c.id}\`): ${safeUrl}${codeSuffix}${confSuffix}${filePreview}`
    );
  }

  const flagged = result.candidates.filter((c) => c.riskReasons.length > 0);
  if (flagged.length > 0) {
    lines.push("\n**安全与边界提示**：");
    const grouped = new Map<string, number[]>();
    for (const c of flagged) {
      const text = c.riskReasons.join("；");
      const list = grouped.get(text) ?? [];
      list.push(c.index);
      grouped.set(text, list);
    }
    for (const [reasonText, indices] of grouped.entries()) {
      const label = indices.map((i) => `#${i}`).join(", ");
      lines.push(`- **${label}**: ${reasonText}`);
    }
  }

  lines.push(
    "\n**CLI 快捷操作**：直接回复例如 `转存 1 到 115`、`推送第 2 项到 115` 或 `转存第 3 项到百度网盘`（支持直接按编号引用，所有写操作均会弹出人工确认门禁）。"
  );

  return lines.join("\n");
}

export function formatBaiduFallbackMarkdown(result: BaiduTransferResult): string {
  if (!result.fallbackCard) {
    return result.message;
  }
  return [
    `> [!WARNING]`,
    `> ${result.message}`,
    "",
    "**手动转存兜底卡片（一键复制）**：",
    "```text",
    result.fallbackCard.copyText,
    "```"
  ].join("\n");
}

/**
 * Generates a self-contained, zero-external-dependency MCP App HTML card (`io.modelcontextprotocol/ui`).
 * - In Antigravity App: listens for `ui/notifications/tool-result` via `window.postMessage`,
 *   sends `ui/initialize`, and triggers `tools/call` when the user clicks transfer buttons.
 * - In standalone preview/browser test mode: supports `window.__STARFIRE_INITIAL_DATA__` injection
 *   or renders a clean default state so desktop & mobile viewports can be visually verified with zero console errors.
 */
export function renderResultsCardHtml(
  initialPayload?: SearchAggregationResult,
  options?: RenderResultsCardOptions
): string {
  const embeddedJson = initialPayload
    ? JSON.stringify(initialPayload).replace(/</g, "\\u003c")
    : "null";
  const boundSourceUrl = isAllowedPosterUrl(
    options?.posterSourceUrl ?? initialPayload?.metadata?.posterUrl
  );
  const validPosterDataUri = boundSourceUrl
    ? isValidPosterDataUri(options?.posterDataUri)
    : undefined;
  const embeddedPosterDataUriJson = validPosterDataUri
    ? JSON.stringify(validPosterDataUri).replace(/</g, "\\u003c")
    : "null";
  const embeddedPosterSourceUrlJson =
    validPosterDataUri && boundSourceUrl
      ? JSON.stringify(boundSourceUrl).replace(/</g, "\\u003c")
      : "null";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Starfire Media Finder — 资源卡片</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-alt: #162033;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-115: #2563eb;
      --accent-baidu: #0d9488;
      --risk-low: #10b981;
      --risk-med: #f59e0b;
      --risk-high: #ef4444;
      --radius: 12px;
    }
    * { box-sizing: border-box; }
    html, body {
      max-width: 100%;
      overflow-x: hidden;
    }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container {
      width: 100%;
      max-width: 920px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .header-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      display: flex;
      gap: 16px;
      align-items: flex-start;
    }
    .poster {
      width: 78px;
      height: 112px;
      border-radius: 8px;
      background: linear-gradient(135deg, #1d4ed8, #0f766e);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 28px;
      flex-shrink: 0;
      overflow: hidden;
    }
    .poster img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .meta-body { flex: 1; min-width: 0; }
    .meta-title {
      margin: 0 0 4px 0;
      font-size: 18px;
      font-weight: 700;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: #0b1220;
      border: 1px solid var(--border);
      color: var(--accent);
    }
    .meta-sub {
      margin: 0 0 8px 0;
      font-size: 13px;
      color: var(--muted);
    }
    .meta-overview {
      margin: 0;
      font-size: 13px;
      color: #cbd5e1;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .banner {
      background: #172554;
      border: 1px solid #1d4ed8;
      color: #bfdbfe;
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .item-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
    }
    .item-main { flex: 1; min-width: 0; }
    .item-top {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .idx-badge {
      background: #0b1220;
      color: var(--accent);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1px 7px;
      font-size: 12px;
      font-weight: 700;
    }
    .source-tag {
      text-transform: uppercase;
      font-size: 11px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 6px;
      background: #0f172a;
      color: #e2e8f0;
      border: 1px solid var(--border);
    }
    .risk-tag {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 6px;
    }
    .risk-low { background: rgba(16,185,129,0.16); color: #6ee7b7; }
    .risk-medium { background: rgba(245,158,11,0.18); color: #fcd34d; }
    .risk-high { background: rgba(239,68,68,0.18); color: #fca5a5; }
    .item-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--text);
      word-break: break-word;
      margin: 0 0 6px 0;
    }
    .item-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 12px;
      color: var(--muted);
    }
    .tag-chip {
      background: var(--surface-alt);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1px 7px;
      color: #cbd5e1;
      font-size: 11px;
    }
    .risk-note {
      margin-top: 6px;
      font-size: 12px;
      color: #fcd34d;
      overflow-wrap: anywhere;
    }
    .item-actions {
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex-shrink: 0;
    }
    .btn {
      border: none;
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      color: #ffffff;
      white-space: nowrap;
      transition: opacity 0.15s ease;
    }
    .btn:hover { opacity: 0.9; }
    .btn-115 { background: var(--accent-115); }
    .btn-baidu { background: var(--accent-baidu); }
    .btn-copy {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text);
    }
    .season-section {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .section-title {
      margin: 2px 0 0 0;
      font-size: 13px;
      font-weight: 700;
      color: #cbd5e1;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .season-card {
      background: linear-gradient(135deg, rgba(30, 58, 138, 0.35), rgba(15, 23, 42, 0.92));
      border: 1px solid #2563eb;
      border-radius: var(--radius);
      padding: 14px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .season-main { flex: 1; min-width: 0; }
    .season-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .season-name {
      font-size: 15px;
      font-weight: 700;
      color: #f8fafc;
    }
    .season-mode {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.16);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.4);
    }
    .season-meta {
      font-size: 12px;
      color: #cbd5e1;
      overflow-wrap: anywhere;
    }
    .season-folder {
      display: inline-block;
      margin-top: 4px;
      padding: 2px 8px;
      border-radius: 6px;
      background: #0b1220;
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #93c5fd;
      overflow-wrap: anywhere;
    }
    .season-warn {
      margin-top: 6px;
      font-size: 12px;
      color: #fde68a;
      overflow-wrap: anywhere;
    }
    .btn-season {
      background: linear-gradient(135deg, #2563eb, #0284c7);
      padding: 10px 14px;
      font-size: 12px;
      flex-shrink: 0;
    }
    .status-toast {
      background: #0b1220;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 12px;
      color: #e2e8f0;
      display: none;
    }
    .status-toast.visible { display: block; }
    .empty {
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
      padding: 28px 16px;
      text-align: center;
      color: var(--muted);
      font-size: 14px;
    }
    @media (max-width: 600px) {
      body { padding: 10px; }
      .header-card { flex-direction: column; align-items: flex-start; }
      .poster { width: 64px; height: 92px; }
      .item-card { flex-direction: column; align-items: stretch; }
      .season-card { flex-direction: column; align-items: stretch; }
      .item-actions { flex-direction: row; flex-wrap: wrap; }
      .btn { flex: 1 1 120px; min-width: 0; white-space: normal; text-align: center; }
      .btn-season { flex: none; width: 100%; }
    }
  </style>
</head>
<body>
  <main class="container" id="app" aria-live="polite"></main>
  <script>
    (function () {
      const INITIAL_DATA = ${embeddedJson};
      const EMBEDDED_POSTER_DATA_URI = ${embeddedPosterDataUriJson};
      const EMBEDDED_POSTER_SOURCE_URL = ${embeddedPosterSourceUrlJson};
      const ALLOWED_POSTER_URL_RE = /^https:\\/\\/(?:image\\.tmdb\\.org|lain\\.bgm\\.tv)\\/[^\\s"'<>\`\\\\]+$/i;
      let rpcId = 1;

      function escapeHtml(str) {
        return String(str ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function sendMcpAppRequest(method, params) {
        const id = rpcId++;
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
        }
        return id;
      }

      function showStatus(msg) {
        const toast = document.getElementById("status-toast");
        if (!toast) return;
        toast.textContent = msg;
        toast.classList.add("visible");
      }

      function render(data) {
        const root = document.getElementById("app");
        if (!root) return;

        if (!data) {
          root.innerHTML = '<div class="empty">正在等待 Starfire Media Finder 返回检索结果…</div>';
          return;
        }

        const meta = data.metadata;
        const title = meta ? meta.title : (data.intent ? data.intent.cleanedTitle : "媒体检索结果");
        const subParts = [];
        if (meta && meta.originalTitle && meta.originalTitle !== meta.title) subParts.push(meta.originalTitle);
        if (meta && meta.year) subParts.push(String(meta.year));
        if (meta && typeof meta.rating === "number") subParts.push("★ " + meta.rating);
        if (meta && meta.imdbId) subParts.push("IMDB: " + meta.imdbId);
        if (meta && meta.provider) subParts.push("来源: " + meta.provider);

        let resolvedPosterSrc = null;
        if (
          EMBEDDED_POSTER_DATA_URI &&
          EMBEDDED_POSTER_SOURCE_URL &&
          meta &&
          meta.posterUrl === EMBEDDED_POSTER_SOURCE_URL
        ) {
          resolvedPosterSrc = EMBEDDED_POSTER_DATA_URI;
        } else if (meta && typeof meta.posterUrl === "string" && ALLOWED_POSTER_URL_RE.test(meta.posterUrl)) {
          resolvedPosterSrc = meta.posterUrl;
        }

        const posterHtml = resolvedPosterSrc
          ? '<img id="poster-img" src="' + escapeHtml(resolvedPosterSrc) + '" alt="' + escapeHtml(title) + '" />'
          : '<span>🎬</span>';

        const metaWarnBanner = Array.isArray(data.metadataWarnings) && data.metadataWarnings.length
          ? '<div class="banner" style="background:#451a03;border-color:#d97706;color:#fde68a;">⚠ 元数据提示：' + escapeHtml(data.metadataWarnings.join("；")) + '</div>'
          : '';

        const demoBanner = data.usedDemoMode
          ? '<div class="banner">当前启用了演示模式（STARFIRE_PANSOU_MODE=demo）。移除该配置即可自动切换至内置按需 PanSou CLI（免 Docker）。</div>'
          : '';

        const statsBanner = Array.isArray(data.providerStats) && data.providerStats.length
          ? '<div class="meta-sub" style="margin-bottom:4px;overflow-wrap:anywhere;">来源召回：' +
              data.providerStats.map(function (s) {
                return '<span class="tag-chip" style="margin-right:6px;margin-bottom:4px;display:inline-block;">' +
                  escapeHtml(s.provider) + ': ' + escapeHtml(String(s.rawCount)) + '</span>';
              }).join("") +
            '</div>'
          : '';

        const items = Array.isArray(data.candidates) ? data.candidates : [];
        const seasonGroups = Array.isArray(data.seasonGroups) ? data.seasonGroups : [];
        let seasonsHtml = '';
        if (seasonGroups.length > 0) {
          seasonsHtml =
            '<section class="season-section">' +
              '<h2 class="section-title">📺 按季整理与一键打包（统一存入同一 115 目录）</h2>' +
              seasonGroups.map(function (g) {
                const indices = Array.isArray(g.candidateIndices) ? g.candidateIndices : [];
                const modeLabel = g.packMode === "complete_pack"
                  ? "整季单链"
                  : (g.packMode === "assembled_scattered"
                    ? "零散拼装 · " + indices.length + " 条链接"
                    : (g.packMode === "multi_season_bundle" ? "多季合集" : "单条候选"));
                const idxBadges = indices.map(function (i) { return "#" + i; }).join(" + ");
                const shareCnt = Number(g.shareLinkCount || 0);
                const offCnt = Number(g.offlineLinkCount || 0);
                const channelParts = [];
                if (shareCnt > 0) channelParts.push(shareCnt + " 条 115 分享");
                if (offCnt > 0) channelParts.push(offCnt + " 条离线任务（需核对）");
                const channelSummary = channelParts.length ? " · " + channelParts.join(" / ") : "";
                const displayPath = g.displayFolderPath || g.recommendedFolderPath;
                const reuseTag = g.reusingExistingFolder
                  ? '<span class="season-mode" style="background:rgba(16,185,129,0.18);color:#6ee7b7;border-color:rgba(16,185,129,0.45);">续传至已有目录</span>'
                  : '';
                const epTag = (g.episodeFrom != null || g.episodeTo != null)
                  ? '<span class="tag-chip">增量 ' + escapeHtml(
                      g.episodeFrom != null && g.episodeTo != null
                        ? "E" + String(g.episodeFrom).padStart(2, "0") + "-E" + String(g.episodeTo).padStart(2, "0")
                        : (g.episodeFrom != null ? "E" + String(g.episodeFrom).padStart(2, "0") + " 起" : "至 E" + String(g.episodeTo).padStart(2, "0"))
                    ) + '</span>'
                  : '';
                const offlineWarn = offCnt > 0
                  ? '<div class="season-warn">⚠ 包含离线链接，请在审批弹窗中人工核对文件名、体积与风险后再确认。</div>'
                  : '';
                const warnHtml = Array.isArray(g.notes) && g.notes.length
                  ? '<div class="season-warn">ℹ ' + escapeHtml(g.notes.join("；")) + '</div>'
                  : '';
                return (
                  '<article class="season-card">' +
                    '<div class="season-main">' +
                      '<div class="season-title-row">' +
                        '<span class="season-name">' + escapeHtml(g.seasonLabel) + '</span>' +
                        '<span class="season-mode">' + escapeHtml(modeLabel) + '</span>' +
                        reuseTag +
                        epTag +
                        '<span class="tag-chip">' + escapeHtml(g.coverageLabel) + '</span>' +
                      '</div>' +
                      '<div class="season-meta">包含候选：' + escapeHtml(idxBadges) + escapeHtml(channelSummary) + ' · 目标目录：</div>' +
                      '<code class="season-folder">' + escapeHtml(displayPath) + '</code>' +
                      offlineWarn +
                      warnHtml +
                    '</div>' +
                    '<button class="btn btn-season" data-action="pan115-season-pack" data-pack-id="' + escapeHtml(g.packId) + '">' +
                      (g.reusingExistingFolder ? '一键续传至原目录' : '一键转存整季至同目录') +
                    '</button>' +
                  '</article>'
                );
              }).join("") +
            '</section>';
        }

        let listHtml = '';

        if (items.length === 0) {
          listHtml = '<div class="empty">未找到符合条件的候选资源，请尝试调整关键词或画质筛选。</div>';
        } else {
          listHtml = '<section class="list">' + items.map(function (c) {
            const riskClass = c.riskLevel === "high" ? "risk-high" : (c.riskLevel === "medium" ? "risk-medium" : "risk-low");
            const riskLabel = c.riskLevel === "high" ? "高风险" : (c.riskLevel === "medium" ? "需人工核对" : "低风险");
            const chips = []
              .concat(c.resolutionTags || [])
              .concat(c.subtitleTags || [])
              .map(function (t) { return '<span class="tag-chip">' + escapeHtml(t) + '</span>'; })
              .join("");

            const riskNote = c.riskReasons && c.riskReasons.length
              ? '<div class="risk-note">⚠ ' + escapeHtml(c.riskReasons.join("；")) + '</div>'
              : '';

            const copyText = c.extractCode ? (c.url + " 提取码: " + c.extractCode) : c.url;

            const primaryBtn = c.recommendedChannel === "baidu"
              ? '<button class="btn btn-baidu" data-action="baidu" data-idx="' + c.index + '">转存至百度网盘</button>'
              : (c.sourceType === "pan115"
                ? '<button class="btn btn-115" data-action="pan115-share" data-idx="' + c.index + '">转存 115 分享</button>'
                : (c.recommendedChannel === "115"
                  ? '<button class="btn btn-115" data-action="pan115" data-idx="' + c.index + '">推送 115 离线下载</button>'
                  : '<span class="tag-chip">需手动打开链接</span>'));

            const secondaryCopyBtn = '<button class="btn btn-copy" data-action="copy" data-copy="' + escapeHtml(copyText) + '">复制链接</button>';

            return (
              '<article class="item-card">' +
                '<div class="item-main">' +
                  '<div class="item-top">' +
                    '<span class="idx-badge">#' + escapeHtml(c.index) + '</span>' +
                    '<span class="source-tag">' + escapeHtml(c.sourceType) + '</span>' +
                    '<span class="risk-tag ' + riskClass + '">' + riskLabel + '</span>' +
                    '<span class="tag-chip">' + escapeHtml(c.sizeLabel) + '</span>' +
                    (typeof c.seeders === "number"
                      ? '<span class="tag-chip">🌱 ' + escapeHtml(String(c.seeders)) + '</span>'
                      : '') +
                  '</div>' +
                  '<h3 class="item-title">' + escapeHtml(c.title) + '</h3>' +
                  '<div class="item-tags">' + chips + '</div>' +
                  riskNote +
                '</div>' +
                '<div class="item-actions">' +
                  primaryBtn +
                  secondaryCopyBtn +
                '</div>' +
              '</article>'
            );
          }).join("") + '</section>';
        }

        root.innerHTML =
          '<section class="header-card">' +
            '<div class="poster">' + posterHtml + '</div>' +
            '<div class="meta-body">' +
              '<h1 class="meta-title">' + escapeHtml(title) + ' <span class="pill">Starfire MCP App</span></h1>' +
              '<p class="meta-sub">' + escapeHtml(subParts.join(" · ")) + '</p>' +
              '<p class="meta-overview">' + escapeHtml((meta && meta.overview) || "自然语言搜影 · 多源去重过滤 · 一键触发审批转存") + '</p>' +
            '</div>' +
          '</section>' +
          metaWarnBanner +
          demoBanner +
          statsBanner +
          '<div id="status-toast" class="status-toast"></div>' +
          seasonsHtml +
          listHtml;

        const posterImg = document.getElementById("poster-img");
        if (posterImg && posterImg.parentElement) {
          posterImg.addEventListener("error", function () {
            if (posterImg.parentElement) {
              posterImg.parentElement.innerHTML = "<span>🎬</span>";
            }
          });
        }

        root.querySelectorAll("button[data-action]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            const action = btn.getAttribute("data-action");
            if (action === "copy") {
              const txt = btn.getAttribute("data-copy") || "";
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(txt).catch(function () {});
              }
              showStatus("已复制资源链接与提取码，可在网盘客户端直接粘贴。");
              return;
            }
            if (action === "pan115-season-pack") {
              const packId = btn.getAttribute("data-pack-id") || "";
              const pack = seasonGroups.find(function (g) { return g.packId === packId; });
              if (!pack) return;
              const expectedIndices = Array.isArray(pack.candidateIndices) ? pack.candidateIndices : [];
              const explicitItems = expectedIndices
                .map(function (i) { return items.find(function (x) { return x.index === i; }); })
                .filter(Boolean)
                .map(function (c) {
                  return {
                    url: c.url,
                    extractCode: c.extractCode,
                    label: c.title
                  };
                });
              if (explicitItems.length === 0 || explicitItems.length !== expectedIndices.length) {
                showStatus("⚠ 打包方案引用已失效或缺少候选链接，请重新执行检索后再试。");
                return;
              }
              const argsPayload = {
                packId: pack.packId,
                folderPath: pack.recommendedFolderPath,
                items: explicitItems
              };
              if (pack.existingTargetCid) argsPayload.existingTargetCid = pack.existingTargetCid;
              if (pack.episodeFrom != null) argsPayload.episodeFrom = pack.episodeFrom;
              if (pack.episodeTo != null) argsPayload.episodeTo = pack.episodeTo;
              sendMcpAppRequest("tools/call", {
                name: "save_115_season_pack",
                arguments: argsPayload
              });
              showStatus("已向 Antigravity 发起「" + pack.seasonLabel + "」" + (pack.reusingExistingFolder ? "续传" : "整季打包转存") + "请求 → " + (pack.displayFolderPath || pack.recommendedFolderPath) + "（Ask 门禁）。");
              return;
            }
            const idx = Number(btn.getAttribute("data-idx"));
            const target = items.find(function (x) { return x.index === idx; });
            if (!target) return;

            if (action === "pan115-share") {
              sendMcpAppRequest("tools/call", {
                name: "save_115_share_link",
                arguments: {
                  shareUrl: target.url,
                  extractCode: target.extractCode
                }
              });
              showStatus("已向 Antigravity 发起 #"+ idx +" 的 115 分享链接转存审批请求（Ask 门禁）。");
            } else if (action === "pan115") {
              sendMcpAppRequest("tools/call", {
                name: "add_115_offline_task",
                arguments: { urls: [target.url], confirmedManualReview: true }
              });
              showStatus("已向 Antigravity 发起 #"+ idx +" 的 115 离线下载审批请求（Ask 门禁）。");
            } else if (action === "baidu") {
              sendMcpAppRequest("tools/call", {
                name: "transfer_to_baidu",
                arguments: {
                  shareUrl: target.url,
                  extractCode: target.extractCode
                }
              });
              showStatus("已向 Antigravity 发起 #"+ idx +" 的百度网盘转存审批请求（Ask 门禁）。");
            }
          });
        });
      }

      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.method === "ui/notifications/tool-result" && msg.params) {
          const payload = msg.params.structuredContent || msg.params.data || null;
          if (payload) render(payload);
        }
      });

      sendMcpAppRequest("ui/initialize", {
        protocolVersion: "2026-01-26",
        appInfo: { name: "starfire-media-finder-ui", version: "1.3.0" },
        appCapabilities: {}
      });

      render(window.__STARFIRE_INITIAL_DATA__ || INITIAL_DATA);
    })();
  </script>
</body>
</html>`;
}
