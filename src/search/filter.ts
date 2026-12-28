import { createHash } from "node:crypto";
import type {
  MediaIntent,
  MediaMetadata,
  RawProviderItem,
  ResourceCandidate,
  ResourceSourceType,
  RiskLevel
} from "../types.js";
import { detectSourceType } from "./pansou.js";
import { parseSeriesInfo } from "./series.js";

const SUSPICIOUS_EXTENSIONS = /\.(?:exe|bat|cmd|msi|scr|vbs|js|ps1|apk|dmg|pkg|lnk)\b/i;
const SUSPICIOUS_SHORTENERS = /https?:\/\/(?:bit\.ly|t\.cn|tinyurl\.com|url\.cn|dwz\.cn)\//i;
const PROMO_SPAM_HINTS = /(?:博彩|澳门赌场|裸聊|点击就送|免费领取红包|破解版安装包)/i;

export function normalizeUrlForDedup(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const magnetMatch = trimmed.match(/xt=urn:btih:([a-zA-Z0-9]{32,40})/i);
  if (magnetMatch?.[1]) {
    return `magnet:btih:${magnetMatch[1].toLowerCase()}`;
  }
  // Normalize 115 share links across 115.com / 115cdn.com / anxia.com by share_code
  const pan115ShareMatch = trimmed.match(
    /^https?:\/\/(?:115|115cdn|anxia)\.com\/s\/([A-Za-z0-9_-]+)/i
  );
  if (pan115ShareMatch?.[1]) {
    return `pan115:share:${pan115ShareMatch[1].toLowerCase()}`;
  }
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    return `${u.hostname.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function extractResolutionTags(title: string): string[] {
  const tags: string[] = [];
  if (/\bremux\b/i.test(title)) tags.push("REMUX");
  if (/\b(?:4k|2160p|uhd)\b/i.test(title)) tags.push("4K");
  if (/\b(?:hdr10\+?|hdr|dolby\s*vision|dv)\b|杜比视界/i.test(title)) tags.push("HDR");
  if (/\b1080p?\b/i.test(title)) tags.push("1080p");
  if (/\b720p?\b/i.test(title)) tags.push("720p");
  if (/\b(?:bluray|blu-ray|bdrip)\b|蓝光|原盘/i.test(title)) tags.push("BluRay");
  if (/\bweb-?dl\b/i.test(title)) tags.push("WEB-DL");
  return Array.from(new Set(tags));
}

export function extractSubtitleTags(title: string): string[] {
  const tags: string[] = [];
  if (/双语|中英|简英|繁英|bilingual/i.test(title)) tags.push("双语");
  if (/简中|简体|中字|中文字幕|chs/i.test(title)) tags.push("简中");
  if (/繁中|繁体|正体|cht/i.test(title)) tags.push("繁中");
  if (/国语|国配|配音/i.test(title)) tags.push("国语");
  if (/生肉|raw\b/i.test(title)) tags.push("生肉");
  return Array.from(new Set(tags));
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[._:：\-/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text: string): string[] {
  // Strip apostrophes first so "Gabby's" and "Gabbys" normalize identically;
  // separate CJK runs from ASCII alphanumeric/digit runs so "沙丘2" -> ["沙丘", "2"] and "沙丘2021" -> ["沙丘", "2021"]
  const separated = text
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/([\u4e00-\u9fff])([a-z0-9])/gi, "$1 $2")
    .replace(/([a-z0-9])([\u4e00-\u9fff])/gi, "$1 $2");
  const normalized = separated.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const tokens: string[] = [];
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    // Split CJK runs into bigrams + single chars so partial Chinese title matches work accurately
    if (/[\u4e00-\u9fff]/.test(part)) {
      if (part.length === 1) {
        tokens.push(part);
      } else {
        for (let i = 0; i < part.length - 1; i++) {
          tokens.push(part.slice(i, i + 2));
        }
      }
    } else {
      tokens.push(part);
    }
  }
  return Array.from(new Set(tokens));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWithDigitBoundary(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const startsDigit = /^\d/.test(needle);
  const endsDigit = /\d$/.test(needle);
  if (!startsDigit && !endsDigit) {
    return haystack.includes(needle);
  }
  const prefix = startsDigit ? "(?<!\\d)" : "";
  const suffix = endsDigit ? "(?!\\d)" : "";
  return new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`).test(haystack);
}

export function extractSizeFromTitle(title: string): { sizeBytes: number; sizeLabel: string } | undefined {
  const match = title.match(
    /(?:^|[\s【[［「（(:：/_-])(\d+(?:\.\d{1,2})?)(?:\s*(TB|GB|MB)|(T|G|M)(?![A-Za-z0-9-]))(?=$|[\s】\]］」）：)/_,-])/i
  );
  const numStr = match?.[1];
  const unitRaw = (match?.[2] ?? match?.[3])?.toUpperCase();
  if (!numStr || !unitRaw) return undefined;
  const num = Number(numStr);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = unitRaw === "T" ? "TB" : unitRaw === "G" ? "GB" : unitRaw === "M" ? "MB" : unitRaw;
  const multiplier = unit === "TB" ? 1024 ** 4 : unit === "GB" ? 1024 ** 3 : 1024 ** 2;
  return {
    sizeBytes: Math.round(num * multiplier),
    sizeLabel: `${num} ${unit}`
  };
}

export function computeTitleSimilarity(candidateTitle: string, referenceTitles: string[]): number {
  const candLower = candidateTitle.toLowerCase();
  const candNorm = normalizeForComparison(candidateTitle);
  const candTokens = new Set(tokenize(candidateTitle));
  if (candTokens.size === 0) return 0;

  let best = 0;
  for (const ref of referenceTitles) {
    const refTrim = ref.trim();
    if (!refTrim) continue;
    const refLower = refTrim.toLowerCase();
    const refNorm = normalizeForComparison(refTrim);
    if (
      containsWithDigitBoundary(candLower, refLower) ||
      (refNorm.length > 0 && containsWithDigitBoundary(candNorm, refNorm))
    ) {
      best = Math.max(best, 1.0);
      continue;
    }
    const refTokens = tokenize(refTrim);
    if (refTokens.length === 0) continue;
    let hits = 0;
    for (const t of refTokens) {
      if (candTokens.has(t)) hits += 1;
    }
    const recall = hits / refTokens.length;
    best = Math.max(best, Number(recall.toFixed(3)));
  }

  return best;
}

export function formatBytes(bytes?: number, fallbackLabel?: string): string {
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    return fallbackLabel.trim();
  }
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return "未知大小";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function assessCandidateRisk(
  item: RawProviderItem,
  sourceType: ResourceSourceType
): { riskLevel: RiskLevel; riskReasons: string[]; requiresManualConfirmation: boolean } {
  const riskReasons: string[] = [];
  let riskLevel: RiskLevel = "low";

  const fileListText = (item.fileNames ?? []).join(" ");
  if (SUSPICIOUS_EXTENSIONS.test(item.title) || SUSPICIOUS_EXTENSIONS.test(fileListText)) {
    riskLevel = "high";
    riskReasons.push("包含可执行或脚本类高危扩展名（如 .exe/.apk/.bat/.js）");
  }
  if (SUSPICIOUS_SHORTENERS.test(item.url)) {
    riskLevel = "high";
    riskReasons.push("使用短链跳转，目标域名不可见");
  }
  if (PROMO_SPAM_HINTS.test(item.title)) {
    riskLevel = "high";
    riskReasons.push("标题命中广告/垃圾引流关键词");
  }
  if (sourceType === "magnet" || sourceType === "ed2k") {
    if (riskLevel === "low") riskLevel = "medium";
    riskReasons.push("磁力/电驴链接无权威自动恶意载荷检测，触发离线前须人工核对文件名与体积");
  }
  if (typeof item.fileCount === "number" && item.fileCount > 500 && sourceType === "baidu") {
    riskReasons.push(`文件数 ${item.fileCount} 超过百度非会员单次 500 项限制，将自动分批转存`);
  }
  if (typeof item.sizeBytes === "number" && item.sizeBytes < 20 * 1024 * 1024 && item.sizeBytes > 0) {
    if (riskLevel === "low") riskLevel = "medium";
    riskReasons.push("资源体积过小（<20MB），疑似样本、字幕包或虚假文件");
  }

  const requiresManualConfirmation =
    riskLevel !== "low" || sourceType === "magnet" || sourceType === "ed2k";

  return { riskLevel, riskReasons, requiresManualConfirmation };
}

export interface FilterOptions {
  intent: MediaIntent;
  metadata: MediaMetadata | null;
  extraReferenceTitles?: string[];
  sourceFilter?: ResourceSourceType[];
  minSimilarity?: number;
  maxResults?: number;
}

const GENERIC_TITLE_PREFIX = /^(?:名称|资源名称|片名|标题)\s*[:：]/i;

function dedupCandidateScore(item: RawProviderItem, similarityScore: number, minSimilarity: number): number {
  let score = similarityScore >= minSimilarity ? 1000 : 0;
  score += similarityScore * 200;
  if (!GENERIC_TITLE_PREFIX.test(item.title.trim())) score += 40;
  if (item.extractCode) score += 20;
  if (item.sizeBytes && item.sizeBytes > 0) score += 10;
  score += Math.min(60, item.title.trim().length);
  return score;
}

function mergeRawProviderItems(winner: RawProviderItem, loser: RawProviderItem): RawProviderItem {
  const maxSeeders =
    winner.seeders !== undefined && loser.seeders !== undefined
      ? Math.max(winner.seeders, loser.seeders)
      : (winner.seeders ?? loser.seeders);
  return {
    ...winner,
    extractCode: winner.extractCode ?? loser.extractCode,
    sizeBytes: winner.sizeBytes ?? loser.sizeBytes,
    sizeLabel: winner.sizeLabel ?? loser.sizeLabel,
    fileCount: winner.fileCount ?? loser.fileCount,
    fileNames:
      winner.fileNames && winner.fileNames.length > 0 ? winner.fileNames : loser.fileNames,
    seeders: maxSeeders
  };
}

export function filterAndRankCandidates(
  rawItems: RawProviderItem[],
  options: FilterOptions
): { candidates: ResourceCandidate[]; filteredOutCount: number } {
  const referenceTitles = Array.from(
    new Set(
      [
        options.intent.cleanedTitle,
        options.metadata?.title,
        options.metadata?.originalTitle,
        ...(options.metadata?.aliases ?? []),
        ...(options.extraReferenceTitles ?? [])
      ].filter((s): s is string => Boolean(s && s.trim().length > 0))
    )
  );

  const minSimilarity = options.minSimilarity ?? 0.35;
  const maxResults = options.maxResults ?? 15;
  const bestByDedupKey = new Map<string, { item: RawProviderItem; similarityScore: number }>();
  let filteredOutCount = 0;

  // Deduplicate by canonical key using similarity-aware scoring and preserving rich metadata from duplicates
  for (const item of rawItems) {
    const sourceType = item.sourceType ?? detectSourceType(item.url);
    if (options.sourceFilter && options.sourceFilter.length > 0 && !options.sourceFilter.includes(sourceType)) {
      filteredOutCount += 1;
      continue;
    }

    const dedupKey = normalizeUrlForDedup(item.url);
    const similarityScore = computeTitleSimilarity(item.title, referenceTitles);
    const existing = bestByDedupKey.get(dedupKey);
    if (!existing) {
      bestByDedupKey.set(dedupKey, { item, similarityScore });
      continue;
    }

    filteredOutCount += 1;
    const existingScore = dedupCandidateScore(existing.item, existing.similarityScore, minSimilarity);
    const nextScore = dedupCandidateScore(item, similarityScore, minSimilarity);
    if (nextScore > existingScore) {
      bestByDedupKey.set(dedupKey, {
        item: mergeRawProviderItems(item, existing.item),
        similarityScore
      });
    } else {
      bestByDedupKey.set(dedupKey, {
        item: mergeRawProviderItems(existing.item, item),
        similarityScore: existing.similarityScore
      });
    }
  }

  const seenMirrorKeys = new Set<string>();
  const kept: Omit<ResourceCandidate, "index">[] = [];

  for (const [dedupKey, { item, similarityScore }] of bestByDedupKey.entries()) {
    const sourceType = item.sourceType ?? detectSourceType(item.url);

    // Collapse exact mirror duplicates (same sourceType + normalized title + same extractCode)
    const mirrorKey = item.extractCode
      ? `${sourceType}:${item.title.trim().toLowerCase().replace(/\s+/g, " ")}:${item.extractCode.toLowerCase()}`
      : "";
    if (mirrorKey && seenMirrorKeys.has(mirrorKey)) {
      filteredOutCount += 1;
      continue;
    }

    if (similarityScore < minSimilarity) {
      filteredOutCount += 1;
      continue;
    }

    if (mirrorKey) seenMirrorKeys.add(mirrorKey);

    const parsedTitleSize =
      item.sizeBytes === undefined && !item.sizeLabel ? extractSizeFromTitle(item.title) : undefined;
    const effectiveSizeBytes = item.sizeBytes ?? parsedTitleSize?.sizeBytes;
    const effectiveSizeLabel = item.sizeLabel ?? parsedTitleSize?.sizeLabel;

    const resolutionTags = extractResolutionTags(item.title);
    const subtitleTags = extractSubtitleTags(item.title);
    const { riskLevel, riskReasons, requiresManualConfirmation } = assessCandidateRisk(
      { ...item, sizeBytes: effectiveSizeBytes },
      sourceType
    );

    let rankScore = similarityScore * 60;
    if (sourceType === "pan115") rankScore += 16;
    else if (sourceType === "magnet") rankScore += 14;
    else if (sourceType === "baidu") rankScore += 10;

    // Year alignment bonus/penalty when user or metadata specifies a release year
    const targetYear = options.intent.year ?? options.metadata?.year;
    if (targetYear) {
      const yearsInTitle = Array.from(item.title.matchAll(/(?<!\d)(19[2-9]\d|20[0-3]\d)(?!\d)/g)).map((m) =>
        Number(m[1])
      );
      if (yearsInTitle.includes(targetYear)) {
        rankScore += 6;
      } else if (yearsInTitle.length > 0) {
        rankScore -= 14;
      }
    }

    if (options.intent.preferredResolution && resolutionTags.includes(options.intent.preferredResolution)) {
      rankScore += 12;
    } else if (resolutionTags.includes("4K") || resolutionTags.includes("1080p")) {
      rankScore += 6;
    }

    if (options.intent.preferredSubtitle) {
      if (options.intent.preferredSubtitle === "bilingual" && subtitleTags.includes("双语")) {
        rankScore += 8;
      } else if (options.intent.preferredSubtitle === "zh-CN" && (subtitleTags.includes("简中") || subtitleTags.includes("双语"))) {
        rankScore += 6;
      }
    }

    if (riskLevel === "high") rankScore -= 40;
    else if (riskLevel === "medium") rankScore -= 5;

    // Seeder health scoring for BT/magnet candidates
    if (typeof item.seeders === "number") {
      if (item.seeders >= 20) rankScore += 6;
      else if (item.seeders >= 5) rankScore += 3;
      else if (item.seeders >= 1) rankScore += 1;
      else rankScore -= 4;
    }

    // Season-range alignment bonus/penalty when user asks for specific season(s)
    const targetSeasonFrom = options.intent.seasonFrom ?? options.intent.season;
    const targetSeasonTo = options.intent.seasonTo ?? options.intent.season;
    const seriesInfo =
      targetSeasonFrom !== undefined || targetSeasonTo !== undefined
        ? parseSeriesInfo(item.title, item.fileNames)
        : undefined;
    if (seriesInfo && seriesInfo.seasons.length > 0) {
      const lo = targetSeasonFrom ?? 1;
      const hi = targetSeasonTo ?? 30;
      const hasInRange = seriesInfo.seasons.some((s) => s >= lo && s <= hi);
      if (hasInRange) {
        rankScore += 14;
        if (seriesInfo.isFullSeason) {
          rankScore += 10;
        }
      } else {
        rankScore -= 25;
      }
    }

    const recommendedChannel: ResourceCandidate["recommendedChannel"] =
      sourceType === "pan115" || sourceType === "magnet" || sourceType === "ed2k"
        ? "115"
        : sourceType === "baidu"
          ? "baidu"
          : "manual";

    const id = createHash("sha256").update(dedupKey).digest("hex").slice(0, 10);

    kept.push({
      id,
      title: item.title,
      url: item.url,
      extractCode: item.extractCode,
      sourceType,
      provider: item.provider,
      sizeBytes: effectiveSizeBytes,
      sizeLabel: formatBytes(effectiveSizeBytes, effectiveSizeLabel),
      fileCount: item.fileCount,
      fileNames:
        item.fileNames && item.fileNames.length > 0
          ? item.fileNames.map((n) => n.trim()).filter(Boolean).slice(0, 30)
          : undefined,
      seeders: item.seeders,
      resolutionTags,
      subtitleTags,
      similarityScore,
      rankScore: Number(rankScore.toFixed(2)),
      riskLevel,
      riskReasons,
      requiresManualConfirmation:
        requiresManualConfirmation || Boolean(options.metadata?.requiresManualConfirmation),
      recommendedChannel,
      updatedAt: item.updatedAt
    });
  }

  kept.sort((a, b) => b.rankScore - a.rankScore);

  let selected: Array<Omit<ResourceCandidate, "index">>;
  const rangeFrom = options.intent.seasonFrom;
  const rangeTo = options.intent.seasonTo;
  if (
    rangeFrom !== undefined &&
    rangeTo !== undefined &&
    rangeTo > rangeFrom &&
    kept.length > maxResults
  ) {
    // Round-robin per-season diversity selection so newer/high-seeder seasons never crowd out earlier requested seasons
    const selectedIds = new Set<string>();
    const chosen: Array<Omit<ResourceCandidate, "index">> = [];
    const buckets = new Map<number, Array<Omit<ResourceCandidate, "index">>>();
    for (let s = rangeFrom; s <= rangeTo; s += 1) {
      buckets.set(s, []);
    }
    for (const c of kept) {
      const info = parseSeriesInfo(c.title, c.fileNames);
      const inRange = info.seasons.filter((s) => s >= rangeFrom && s <= rangeTo);
      if (inRange.length === 0) continue;
      for (const s of inRange) {
        buckets.get(s)?.push(c);
      }
    }
    for (const list of buckets.values()) {
      list.sort((a, b) => {
        const aHigh = a.riskLevel === "high" ? 1 : 0;
        const bHigh = b.riskLevel === "high" ? 1 : 0;
        if (aHigh !== bHigh) return aHigh - bHigh;
        const aFull = parseSeriesInfo(a.title, a.fileNames).isFullSeason ? 1 : 0;
        const bFull = parseSeriesInfo(b.title, b.fileNames).isFullSeason ? 1 : 0;
        if (aFull !== bFull) return bFull - aFull;
        return b.rankScore - a.rankScore;
      });
    }

    let madeProgress = true;
    while (chosen.length < maxResults && madeProgress) {
      madeProgress = false;
      for (let s = rangeFrom; s <= rangeTo && chosen.length < maxResults; s += 1) {
        const list = buckets.get(s) ?? [];
        const pick = list.find((item) => !selectedIds.has(item.id));
        if (pick) {
          selectedIds.add(pick.id);
          chosen.push(pick);
          madeProgress = true;
        }
      }
    }
    for (const c of kept) {
      if (chosen.length >= maxResults) break;
      if (!selectedIds.has(c.id)) {
        selectedIds.add(c.id);
        chosen.push(c);
      }
    }
    selected = chosen.sort((a, b) => b.rankScore - a.rankScore);
  } else {
    selected = kept.slice(0, maxResults);
  }

  filteredOutCount += Math.max(0, kept.length - selected.length);

  const candidates: ResourceCandidate[] = selected.map((c, idx) => ({
    ...c,
    index: idx + 1
  }));

  return { candidates, filteredOutCount };
}
