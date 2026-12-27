import type { MediaType, ResourceCandidate, SeasonConfidence } from "../types.js";

export interface ParsedSeriesInfo {
  seasons: number[];
  isMultiSeason: boolean;
  isFullSeason: boolean;
  expectedTotalEpisodes?: number;
  episodes: number[];
  episodeRangesLabel: string;
  hasSeriesSignals: boolean;
}

export interface SeasonPackGroup {
  packId: string;
  seasonNumber: number; // 0 for multi-season bundle, >= 1 for specific season
  seasonLabel: string;
  packMode: "complete_pack" | "assembled_scattered" | "partial_single" | "multi_season_bundle";
  recommendedFolderPath: string;
  displayFolderPath?: string;
  existingTargetCid?: string;
  reusingExistingFolder?: boolean;
  episodeFrom?: number;
  episodeTo?: number;
  coverageLabel: string;
  coveredEpisodeCount?: number;
  missingEpisodes: number[];
  candidateIndices: number[];
  candidateIds: string[];
  shareLinkCount: number;
  offlineLinkCount: number;
  notes: string[];
}

const MAX_SEASON_NUMBER = 30;
const MAX_EPISODE_NUMBER = 500;
const MAX_PACK_LINKS = 20;

const CHINESE_DIGIT_MAP: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
};

export function parseChineseNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isInteger(val) && val > 0 ? val : undefined;
  }

  if (trimmed === "十") return 10;
  if (trimmed.includes("十")) {
    const [tensPart, onesPart] = trimmed.split("十");
    const tens = tensPart ? CHINESE_DIGIT_MAP[tensPart] : 1;
    const ones = onesPart ? CHINESE_DIGIT_MAP[onesPart] : 0;
    if (tens === undefined || ones === undefined) return undefined;
    const total = tens * 10 + ones;
    return total > 0 ? total : undefined;
  }

  if (trimmed.length === 1 && CHINESE_DIGIT_MAP[trimmed] !== undefined) {
    const val = CHINESE_DIGIT_MAP[trimmed]!;
    return val > 0 ? val : undefined;
  }
  return undefined;
}

export function sanitizeFolderSegment(raw: string, fallback = "Series"): string {
  const withoutControls = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? " " : ch)).join("");
  const cleaned = withoutControls
    .replace(/[/\\:*?"<>|]/g, " ")
    .replace(/\.\.+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 80)
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

function addRange(set: Set<number>, start: number, end: number, cap: number): void {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return;
  if (start <= 0 || end <= 0 || start > end || start > cap || end > cap) return;
  if (end - start > MAX_EPISODE_NUMBER) return;
  for (let n = start; n <= end; n += 1) {
    set.add(n);
  }
}

export function formatEpisodeRanges(episodes: ReadonlyArray<number>): string {
  if (episodes.length === 0) return "";
  const sorted = Array.from(new Set(episodes)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  const pad = (n: number) => (n < 100 ? String(n).padStart(2, "0") : String(n));

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    ranges.push(start === prev ? `E${pad(start)}` : `E${pad(start)}-E${pad(prev)}`);
    start = cur;
    prev = cur;
  }
  ranges.push(start === prev ? `E${pad(start)}` : `E${pad(start)}-E${pad(prev)}`);
  return ranges.join(", ");
}

const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|mov|ts|m2ts|wmv|flv|webm|rmvb|iso)$/i;
const FOLDER_SERIES_SIGNAL_RE =
  /\bS\d{1,2}\b|\bSeason\s*\d{1,2}\b|\b\d{1,2}(?:st|nd|rd|th)\s*Season\b|第\s*[一二三四五六七八九十两\d]{1,3}\s*[季集话話]|第\s*[一二三四五六1-6]\s*期|全\s*[一二三四五六七八九十两\d]{1,3}\s*[季集话話期]|\bS\d{1,2}E[Pp]?\d{1,3}\b|(?:^|[\s【[［（(._-])[1-6]\s*期(?=$|[\s】\]］）)._+-])|\d{1,3}\s*[-~至到]\s*\d{1,3}\s*(?:TV|OVA|OAD)?(?:[集话話]|全集|完结)/i;

export const SEASON_SEGMENT_RE =
  /^(?:Season\s*0?(\d{1,2})|S0?(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s*Season|第\s*([一二三四五六七八九十两\d]{1,3})\s*季|第\s*([一二三四五六1-6])\s*期|([1-6])\s*期)$/i;

export const SPECIALS_SEGMENT_RE =
  /^(?:Specials|Season\s*00?|OVA|OAD|SP|番外|剧场版)$/i;

const SPECIALS_HINT_RE =
  /\b(?:ova|oad|specials?|sp)\b|剧场版|特典|番外|总集篇/i;

export function isSpecialsHint(text: string): boolean {
  return SPECIALS_HINT_RE.test(text);
}

export function classifyCandidateSeasonSignal(
  candidate: Pick<ResourceCandidate, "title" | "fileNames">,
  info?: ParsedSeriesInfo
): { inferredSeasons: number[]; seasonConfidence: SeasonConfidence } {
  const parsed = info ?? parseSeriesInfo(candidate.title, candidate.fileNames);
  if (parsed.isMultiSeason) {
    return { inferredSeasons: parsed.seasons, seasonConfidence: "explicit" };
  }
  if (parsed.seasons.length === 1) {
    return { inferredSeasons: parsed.seasons, seasonConfidence: "explicit" };
  }
  const combinedText = [candidate.title, ...(candidate.fileNames ?? [])].join(" ");
  if (isSpecialsHint(combinedText) && parsed.episodes.length === 0) {
    return { inferredSeasons: [0], seasonConfidence: "ambiguous" };
  }
  if (parsed.episodes.length > 0 || parsed.isFullSeason) {
    return { inferredSeasons: [], seasonConfidence: "inferred_default" };
  }
  return { inferredSeasons: [], seasonConfidence: "ambiguous" };
}

export function extractSeasonNumberFromFolderPath(folderPath: string): number | undefined {
  const segments = folderPath
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    const match = seg.match(SEASON_SEGMENT_RE);
    if (!match) continue;
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6];
    if (!raw) continue;
    const num = parseChineseNumber(raw);
    if (num && num >= 1 && num <= MAX_SEASON_NUMBER) {
      return num;
    }
  }
  return undefined;
}

export function stripTrailingSeasonFolderSegment(
  folderPath: string,
  options?: { stripSpecials?: boolean }
): string {
  const segments = folderPath
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  while (segments.length > 0) {
    const tail = segments[segments.length - 1]!;
    if (SEASON_SEGMENT_RE.test(tail) || (options?.stripSpecials && SPECIALS_SEGMENT_RE.test(tail))) {
      segments.pop();
    } else {
      break;
    }
  }
  return segments.length > 0 ? `/${segments.join("/")}` : "";
}

function extractSeasonsAndEpisodesFromText(text: string): {
  seasons: Set<number>;
  episodes: Set<number>;
  isMultiSeasonPhrase: boolean;
  isFullSeasonPhrase: boolean;
  expectedTotalEpisodes?: number;
} {
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  let isMultiSeasonPhrase = false;
  let isFullSeasonPhrase = false;
  let expectedTotalEpisodes: number | undefined;

  // Mask common technical specs so numbers like 1080p, 2160p, x265, 10bit, HDR10 never false-trigger
  const masked = text
    .replace(/\b(?:2160|1080|720|480)[pi]\b/gi, " ")
    .replace(/\b[xh]\.?26[45]\b/gi, " ")
    .replace(/\b\d{1,2}bit\b/gi, " ")
    .replace(/\bhdr\d*\+?\b/gi, " ")
    .replace(/\bddp?\s*\d(?:\.\d)?\b/gi, " ")
    .replace(/\b(?:19[5-9]\d|20[0-3]\d)\b/g, " ");

  // Multi-season ranges: S01-S03 / 第1-3季 / 第一至第三季 / 全3季
  for (const m of masked.matchAll(/\bS0?(\d{1,2})\s*[-~至到]\s*S0?(\d{1,2})\b/gi)) {
    const s1 = Number(m[1]);
    const s2 = Number(m[2]);
    if (s1 >= 1 && s2 >= s1 && s2 <= MAX_SEASON_NUMBER) {
      addRange(seasons, s1, s2, MAX_SEASON_NUMBER);
      if (s2 > s1) isMultiSeasonPhrase = true;
    }
  }
  for (const m of masked.matchAll(
    /第\s*([一二三四五六七八九十两\d]{1,3})\s*[季期]?\s*[-~至到]\s*第?\s*([一二三四五六七八九十两\d]{1,3})\s*[季期]/g
  )) {
    const s1 = parseChineseNumber(m[1]!);
    const s2 = parseChineseNumber(m[2]!);
    if (s1 && s2 && s2 >= s1 && s2 <= MAX_SEASON_NUMBER) {
      addRange(seasons, s1, s2, MAX_SEASON_NUMBER);
      if (s2 > s1) isMultiSeasonPhrase = true;
    }
  }
  for (const m of masked.matchAll(/全\s*([一二三四五六七八九十两\d]{1,3})\s*季/g)) {
    const n = parseChineseNumber(m[1]!);
    if (n && n >= 2 && n <= MAX_SEASON_NUMBER) {
      addRange(seasons, 1, n, MAX_SEASON_NUMBER);
      isMultiSeasonPhrase = true;
      isFullSeasonPhrase = true;
    } else if (n === 1) {
      seasons.add(1);
      isFullSeasonPhrase = true;
    }
  }
  // Single season markers: S01, S01E05, Season 2, 2nd Season, 第四季, 第二期, 2期
  for (const m of masked.matchAll(/\bS(\d{1,2})(?=E[Pp]?\d{1,3}\b|\b|[^a-zA-Z0-9])/gi)) {
    const s = Number(m[1]);
    if (s >= 1 && s <= MAX_SEASON_NUMBER) seasons.add(s);
  }
  for (const m of masked.matchAll(/\bSeason\s*0?(\d{1,2})\b/gi)) {
    const s = Number(m[1]);
    if (s >= 1 && s <= MAX_SEASON_NUMBER) seasons.add(s);
  }
  for (const m of masked.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)\s*Season\b/gi)) {
    const s = Number(m[1]);
    if (s >= 1 && s <= MAX_SEASON_NUMBER) seasons.add(s);
  }
  for (const m of masked.matchAll(/第\s*([一二三四五六七八九十两\d]{1,3})\s*季/g)) {
    const s = parseChineseNumber(m[1]!);
    if (s && s >= 1 && s <= MAX_SEASON_NUMBER) seasons.add(s);
  }
  for (const m of masked.matchAll(/第\s*([一二三四五六1-6])\s*期/g)) {
    const s = parseChineseNumber(m[1]!);
    if (s && s >= 1 && s <= 6) seasons.add(s);
  }
  for (const m of masked.matchAll(/(?:^|[\s【[［（(._-])([1-6])\s*期(?=$|[\s】\]］）)._+-])/g)) {
    const s = Number(m[1]);
    if (s >= 1 && s <= 6) seasons.add(s);
  }
  if (/全季/.test(masked)) {
    isFullSeasonPhrase = true;
    // Only treat "全季" as multi-season when no single specific season (e.g. "第一季 全季") was named
    if (seasons.size !== 1) {
      isMultiSeasonPhrase = true;
    }
  }

  // Ongoing updates: "更新至10集", "更新至第10集", "更至10话" -> episodes 1..10
  for (const m of masked.matchAll(/(?:更新至|更至)\s*第?\s*(\d{1,3})\s*[集话話]/g)) {
    const upto = Number(m[1]);
    if (upto >= 1 && upto <= MAX_EPISODE_NUMBER) {
      addRange(episodes, 1, upto, MAX_EPISODE_NUMBER);
    }
  }

  // Full season count phrases: 全24集 / 全12话 / Complete / 全集 / 完结 / 合集
  const totalMatch = masked.match(/全\s*(\d{1,3})\s*[集话話期]/);
  if (totalMatch?.[1]) {
    const total = Number(totalMatch[1]);
    if (total >= 2 && total <= MAX_EPISODE_NUMBER) {
      expectedTotalEpisodes = total;
      isFullSeasonPhrase = true;
    }
  }
  if (/\bcomplete\b/i.test(masked) || /全集|整季|完结|合集/.test(masked)) {
    isFullSeasonPhrase = true;
  }

  // Explicit episode ranges: E01-E12, S01E01-S01E12, EP13-24, 第01-12集, [01-12集], [01-19TV全集+SP]
  for (const m of masked.matchAll(
    /\b(?:S\d{1,2})?E[Pp]?(\d{1,3})\s*[-~至到]\s*(?:S\d{1,2})?(?:E[Pp]?)?(\d{1,3})\b/gi
  )) {
    addRange(episodes, Number(m[1]), Number(m[2]), MAX_EPISODE_NUMBER);
  }
  for (const m of masked.matchAll(/第\s*(\d{1,3})\s*[-~至到]\s*第?\s*(\d{1,3})\s*[集话話]/g)) {
    addRange(episodes, Number(m[1]), Number(m[2]), MAX_EPISODE_NUMBER);
  }
  for (const m of masked.matchAll(
    /(?:^|[\s【[［（(._-])(\d{1,3})\s*[-~至到]\s*(\d{1,3})\s*(?:TV|OVA|OAD)?(?:[集话話]|全集|完结)/gi
  )) {
    addRange(episodes, Number(m[1]), Number(m[2]), MAX_EPISODE_NUMBER);
  }

  // Single episodes: S01E05, E05, EP12, 第05集 (not followed by p/k/bit/fps)
  for (const m of masked.matchAll(
    /\b(?:S\d{1,2})?E[Pp]?(\d{1,3})(?![pk]|bit|fps|[a-zA-Z0-9])/gi
  )) {
    const ep = Number(m[1]);
    if (ep >= 1 && ep <= MAX_EPISODE_NUMBER) episodes.add(ep);
  }
  for (const m of masked.matchAll(/第\s*(\d{1,3})\s*[集话話]/g)) {
    const ep = Number(m[1]);
    if (ep >= 1 && ep <= MAX_EPISODE_NUMBER) episodes.add(ep);
  }

  return {
    seasons,
    episodes,
    isMultiSeasonPhrase,
    isFullSeasonPhrase,
    expectedTotalEpisodes
  };
}

export function parseSeriesInfo(
  title: string,
  fileNames?: string[],
  fileListTruncated = false
): ParsedSeriesInfo {
  const fromTitle = extractSeasonsAndEpisodesFromText(title);
  const seasons = new Set(fromTitle.seasons);
  const episodes = new Set(fromTitle.episodes);
  let isMultiSeason = fromTitle.isMultiSeasonPhrase || seasons.size > 1;
  let isFullSeason = fromTitle.isFullSeasonPhrase;
  let expectedTotalEpisodes = fromTitle.expectedTotalEpisodes;

  let fileFullSeasonPhrase = false;
  if (fileNames && fileNames.length > 0) {
    const fileSeasons = new Set<number>();
    const fileEpisodes = new Set<number>();
    for (const file of fileNames) {
      const trimmed = file.trim();
      if (!trimmed) continue;
      // Include both media files AND top-level share folder names carrying season/episode markers
      if (!VIDEO_EXT_RE.test(trimmed) && !FOLDER_SERIES_SIGNAL_RE.test(trimmed)) {
        continue;
      }
      const parsed = extractSeasonsAndEpisodesFromText(trimmed);
      for (const s of parsed.seasons) fileSeasons.add(s);
      for (const e of parsed.episodes) fileEpisodes.add(e);
      if (parsed.isMultiSeasonPhrase) isMultiSeason = true;
      if (parsed.isFullSeasonPhrase) {
        isFullSeason = true;
        fileFullSeasonPhrase = true;
      }
      if (!expectedTotalEpisodes && parsed.expectedTotalEpisodes) {
        expectedTotalEpisodes = parsed.expectedTotalEpisodes;
      }
    }
    for (const s of fileSeasons) seasons.add(s);
    if (fileSeasons.size > 1) isMultiSeason = true;
    if (fileEpisodes.size > 0 && fileSeasons.size <= 1) {
      for (const e of fileEpisodes) episodes.add(e);
      if (!fileListTruncated && fileEpisodes.size >= 4 && !expectedTotalEpisodes && isFullSeason) {
        expectedTotalEpisodes = fileEpisodes.size;
      }
    }
  }

  const sortedSeasons = Array.from(seasons).sort((a, b) => a - b);
  const sortedEpisodes = Array.from(episodes).sort((a, b) => a - b);

  // If explicit episodes were discovered WITHOUT an explicit total-episode claim ("全N集")
  // or strict full-season word ("Complete"/"全集"/"整季"), do NOT let generic words like
  // "合集"/"完结" masquerade a partial split as a complete season pack.
  // Never downgrade a title-declared complete pack (e.g. "全24集") due to a truncated /share/snap sample.
  const hasStrictFullSeasonMarker =
    Boolean(expectedTotalEpisodes) ||
    /\bcomplete\b|全集|整季/i.test(title) ||
    (fileFullSeasonPhrase && (fileNames ?? []).some((n) => /\bcomplete\b|全集|整季/i.test(n)));
  if (sortedEpisodes.length > 0 && !hasStrictFullSeasonMarker) {
    isFullSeason = false;
  } else if (
    fromTitle.expectedTotalEpisodes &&
    !fileListTruncated &&
    fromTitle.episodes.size > 0 &&
    fromTitle.episodes.size < fromTitle.expectedTotalEpisodes
  ) {
    isFullSeason = false;
  }

  const hasSeriesSignals =
    sortedSeasons.length > 0 || sortedEpisodes.length > 0 || isMultiSeason || isFullSeason;

  let episodeRangesLabel = "未知集数";
  if (isFullSeason && expectedTotalEpisodes) {
    episodeRangesLabel = `全${expectedTotalEpisodes}集`;
  } else if (sortedEpisodes.length > 0) {
    episodeRangesLabel = formatEpisodeRanges(sortedEpisodes);
  } else if (isMultiSeason) {
    episodeRangesLabel = "多季合集";
  } else if (isFullSeason) {
    episodeRangesLabel = "整季合集";
  }

  return {
    seasons: sortedSeasons,
    isMultiSeason,
    isFullSeason,
    expectedTotalEpisodes,
    episodes: sortedEpisodes,
    episodeRangesLabel,
    hasSeriesSignals
  };
}

interface ParsedCandidateEntry {
  candidate: ResourceCandidate;
  info: ParsedSeriesInfo;
}

function isTransferableTo115(c: ResourceCandidate): boolean {
  return (c.sourceType === "pan115" || c.recommendedChannel === "115") && c.riskLevel !== "high";
}

function preferCompleteCandidate(a: ParsedCandidateEntry, b: ParsedCandidateEntry): number {
  const aIsShare = a.candidate.sourceType === "pan115" ? 1 : 0;
  const bIsShare = b.candidate.sourceType === "pan115" ? 1 : 0;
  if (aIsShare !== bIsShare) {
    // Prefer 115 share over magnet unless magnet outscores by > 18 points
    if (aIsShare && b.candidate.rankScore - a.candidate.rankScore <= 18) return -1;
    if (bIsShare && a.candidate.rankScore - b.candidate.rankScore <= 18) return 1;
  }
  const aEpCount = a.info.expectedTotalEpisodes ?? a.info.episodes.length;
  const bEpCount = b.info.expectedTotalEpisodes ?? b.info.episodes.length;
  if (aEpCount !== bEpCount) return bEpCount - aEpCount;
  return b.candidate.rankScore - a.candidate.rankScore;
}

function findMissingEpisodes(covered: Set<number>, upperBound: number): number[] {
  const missing: number[] = [];
  for (let ep = 1; ep <= upperBound; ep += 1) {
    if (!covered.has(ep)) missing.push(ep);
  }
  return missing;
}

function padSeason(seasonNumber: number): string {
  return String(seasonNumber).padStart(2, "0");
}

export interface RememberedFolderHint {
  targetCid: string;
  folderPath: string;
  relativeFolderPath?: string;
  transferredEpisodes: number[];
}

export function isEpisodeInTargetRange(
  ep: number,
  episodeFrom?: number,
  episodeTo?: number
): boolean {
  if (episodeFrom !== undefined && ep < episodeFrom) return false;
  if (episodeTo !== undefined && ep > episodeTo) return false;
  return true;
}

export function buildDisplayFolderPath(relPath: string, defaultRootLabel?: string): string {
  const cleanRel = `/${relPath.trim().replace(/^\/+|\/+$/g, "")}`;
  if (!defaultRootLabel) return cleanRel;
  const strippedRoot = defaultRootLabel.trim().replace(/^\/+|\/+$/g, "");
  if (!strippedRoot || /^cid:\d+$/i.test(strippedRoot)) {
    return cleanRel;
  }
  const cleanRoot = `/${strippedRoot}`;
  if (cleanRel === cleanRoot || cleanRel.startsWith(`${cleanRoot}/`)) {
    return cleanRel;
  }
  return `${cleanRoot}${cleanRel}`;
}

export interface BuildSeasonPacksParams {
  seriesTitle: string;
  mediaType: MediaType;
  requestedSeason?: number;
  seasonFrom?: number;
  seasonTo?: number;
  episodeFrom?: number;
  episodeTo?: number;
  rememberedFolders?: ReadonlyMap<number, RememberedFolderHint>;
  defaultRootLabel?: string;
  candidates: ResourceCandidate[];
  episodeCountHint?: number;
}

export function buildSeasonPacks(params: BuildSeasonPacksParams): SeasonPackGroup[] {
  const {
    seriesTitle,
    mediaType,
    requestedSeason,
    seasonFrom,
    seasonTo,
    episodeFrom,
    episodeTo,
    rememberedFolders,
    defaultRootLabel,
    candidates,
    episodeCountHint
  } = params;
  if (candidates.length === 0) return [];
  const hasEpisodeFilter = episodeFrom !== undefined || episodeTo !== undefined;
  const minEpBound = episodeFrom ?? 1;

  const parsedAll: ParsedCandidateEntry[] = candidates.map((candidate) => ({
    candidate,
    info: parseSeriesInfo(
      candidate.title,
      candidate.fileNames,
      Boolean(
        candidate.fileListTruncated ||
          (typeof candidate.fileCount === "number" &&
            candidate.fileNames &&
            candidate.fileCount > candidate.fileNames.length)
      )
    )
  }));

  const isSeriesQuery =
    mediaType === "tv" ||
    mediaType === "anime" ||
    requestedSeason !== undefined ||
    parsedAll.some((entry) => entry.info.hasSeriesSignals);

  if (!isSeriesQuery) return [];

  const transferable = parsedAll.filter((entry) => isTransferableTo115(entry.candidate));
  if (transferable.length === 0) return [];

  const safeTitle = sanitizeFolderSegment(seriesTitle, "Series");
  const multiSeasonEntries: ParsedCandidateEntry[] = [];
  const seasonBuckets = new Map<number, ParsedCandidateEntry[]>();

  for (const entry of transferable) {
    if (entry.info.isMultiSeason) {
      multiSeasonEntries.push(entry);
      continue;
    }

    let seasonNum: number | undefined;
    if (entry.info.seasons.length === 1) {
      seasonNum = entry.info.seasons[0];
    } else if (
      entry.info.episodes.length > 0 ||
      entry.info.isFullSeason ||
      mediaType === "tv" ||
      mediaType === "anime"
    ) {
      seasonNum = requestedSeason ?? 1;
    }

    if (seasonNum === undefined) continue;
    const list = seasonBuckets.get(seasonNum) ?? [];
    list.push(entry);
    seasonBuckets.set(seasonNum, list);
  }

  const packs: SeasonPackGroup[] = [];

  const seasonNumbers = Array.from(seasonBuckets.keys()).sort((a, b) => {
    if (requestedSeason !== undefined) {
      if (a === requestedSeason && b !== requestedSeason) return -1;
      if (b === requestedSeason && a !== requestedSeason) return 1;
    }
    if (seasonFrom !== undefined && seasonTo !== undefined) {
      const aIn = a >= seasonFrom && a <= seasonTo;
      const bIn = b >= seasonFrom && b <= seasonTo;
      if (aIn !== bIn) return aIn ? -1 : 1;
    }
    return a - b;
  });

  for (const seasonNumber of seasonNumbers) {
    const entries = seasonBuckets.get(seasonNumber) ?? [];
    if (entries.length === 0) continue;

    const remembered = rememberedFolders?.get(seasonNumber);
    const baseRelPath = `/${safeTitle}/Season ${padSeason(seasonNumber)}`;
    // Always keep recommendedFolderPath relative to baseCid so fallback ensureFolderPath never double-nests!
    const folderPath = remembered?.relativeFolderPath || baseRelPath;
    const displayFolderPath = remembered
      ? remembered.folderPath
      : buildDisplayFolderPath(baseRelPath, defaultRootLabel);
    const packId = `season-${padSeason(seasonNumber)}`;
    const reuseNote = remembered
      ? `将续传至已有 115 目录 ${remembered.folderPath}${
          remembered.transferredEpisodes.length > 0
            ? `（上次已存至 E${String(Math.max(...remembered.transferredEpisodes)).padStart(2, "0")}）`
            : ""
        }，不会重复新建`
      : undefined;

    const rangeLabelText =
      episodeFrom !== undefined && episodeTo !== undefined
        ? `E${String(episodeFrom).padStart(2, "0")}-E${String(episodeTo).padStart(2, "0")}`
        : episodeFrom !== undefined
          ? `E${String(episodeFrom).padStart(2, "0")} 起`
          : episodeTo !== undefined
            ? `至 E${String(episodeTo).padStart(2, "0")}`
            : "";

    // Case 1: Complete season pack exists (exclude packs known to end before episodeFrom)
    const completeCandidates = entries
      .filter((e) => {
        if (!e.info.isFullSeason) return false;
        if (episodeFrom !== undefined) {
          if (e.info.expectedTotalEpisodes !== undefined && e.info.expectedTotalEpisodes < episodeFrom) {
            return false;
          }
          if (
            e.info.expectedTotalEpisodes === undefined &&
            !e.candidate.fileListTruncated &&
            e.info.episodes.length > 0 &&
            Math.max(...e.info.episodes) < episodeFrom
          ) {
            return false;
          }
        }
        return true;
      })
      .sort(preferCompleteCandidate);

    if (completeCandidates.length > 0) {
      const best = completeCandidates[0]!;
      const epTotal =
        best.info.expectedTotalEpisodes ??
        (best.info.episodes.length > 0 ? best.info.episodes.length : undefined);
      const baseCoverage = epTotal
        ? `全${epTotal}集 (整季单链)`
        : best.info.episodeRangesLabel !== "未知集数"
          ? `${best.info.episodeRangesLabel} (整季单链)`
          : "整季合集 (单链)";
      const coverageLabel = hasEpisodeFilter
        ? `增量筛选：${rangeLabelText}${
            episodeFrom !== undefined && episodeFrom > 1
              ? `（转存时自动跳过 E01-${String(episodeFrom - 1).padStart(2, "0")}）`
              : ""
          }`
        : baseCoverage;
      const isShare = best.candidate.sourceType === "pan115";
      const notes: string[] = [];
      if (reuseNote) notes.push(reuseNote);
      if (entries.length > 1) {
        notes.push(`已从 ${entries.length} 条候选中优选整季单链 #${best.candidate.index}`);
      }
      if (hasEpisodeFilter) {
        notes.push("转存 115 分享时将按文件集数精准筛选，若分享未按单集命名则安全全量转存");
      }
      packs.push({
        packId,
        seasonNumber,
        seasonLabel: `第 ${seasonNumber} 季`,
        packMode: "complete_pack",
        recommendedFolderPath: folderPath,
        displayFolderPath,
        existingTargetCid: remembered?.targetCid,
        reusingExistingFolder: Boolean(remembered),
        episodeFrom,
        episodeTo,
        coverageLabel,
        coveredEpisodeCount: epTotal,
        missingEpisodes: [],
        candidateIndices: [best.candidate.index],
        candidateIds: [best.candidate.id],
        shareLinkCount: isShare ? 1 : 0,
        offlineLinkCount: isShare ? 0 : 1,
        notes
      });
      continue;
    }

    // Case 2: Scattered / partial episode links -> greedy minimum set cover strictly over [episodeFrom..episodeTo]
    const withEpisodes = entries.filter((e) =>
      hasEpisodeFilter
        ? e.info.episodes.some((ep) => isEpisodeInTargetRange(ep, episodeFrom, episodeTo))
        : e.info.episodes.length > 0
    );
    if (withEpisodes.length === 0) {
      if (
        hasEpisodeFilter &&
        entries.some(
          (e) =>
            e.info.episodes.length > 0 ||
            (episodeFrom !== undefined &&
              e.info.expectedTotalEpisodes !== undefined &&
              e.info.expectedTotalEpisodes < episodeFrom)
        )
      ) {
        // Every annotated candidate lies strictly outside requested [episodeFrom..episodeTo] — do NOT emit stale links!
        continue;
      }
      const best = [...entries].sort(preferCompleteCandidate)[0]!;
      const isShare = best.candidate.sourceType === "pan115";
      const notes = [
        ...(reuseNote ? [reuseNote] : []),
        "候选未标注具体集数，已选评分最高项，转存前请核对标题与文件列表"
      ];
      packs.push({
        packId,
        seasonNumber,
        seasonLabel: `第 ${seasonNumber} 季`,
        packMode: "partial_single",
        recommendedFolderPath: folderPath,
        displayFolderPath,
        existingTargetCid: remembered?.targetCid,
        reusingExistingFolder: Boolean(remembered),
        episodeFrom,
        episodeTo,
        coverageLabel: hasEpisodeFilter ? `未标注集数（目标 ${rangeLabelText}）` : "未标注集数",
        missingEpisodes: [],
        candidateIndices: [best.candidate.index],
        candidateIds: [best.candidate.id],
        shareLinkCount: isShare ? 1 : 0,
        offlineLinkCount: isShare ? 0 : 1,
        notes
      });
      continue;
    }

    const covered = new Set<number>();
    const remaining = [...withEpisodes];
    const chosen: ParsedCandidateEntry[] = [];

    while (remaining.length > 0 && chosen.length < MAX_PACK_LINKS) {
      let bestIdx = -1;
      let bestTuple: [number, number, number, number] | null = null;

      for (let i = 0; i < remaining.length; i += 1) {
        const entry = remaining[i]!;
        let newCount = 0;
        let overlapCount = 0;
        for (const ep of entry.info.episodes) {
          if (hasEpisodeFilter && !isEpisodeInTargetRange(ep, episodeFrom, episodeTo)) continue;
          if (covered.has(ep)) overlapCount += 1;
          else newCount += 1;
        }
        if (newCount === 0) continue;

        const isShare = entry.candidate.sourceType === "pan115" ? 1 : 0;
        const candidateTuple: [number, number, number, number] = [
          newCount,
          isShare,
          -overlapCount,
          entry.candidate.rankScore
        ];

        if (!bestTuple) {
          bestIdx = i;
          bestTuple = candidateTuple;
        } else {
          for (let k = 0; k < 4; k += 1) {
            if (candidateTuple[k]! !== bestTuple[k]!) {
              if (candidateTuple[k]! > bestTuple[k]!) {
                bestIdx = i;
                bestTuple = candidateTuple;
              }
              break;
            }
          }
        }
      }

      if (bestIdx === -1) break;
      const [picked] = remaining.splice(bestIdx, 1);
      chosen.push(picked!);
      for (const ep of picked!.info.episodes) {
        if (!hasEpisodeFilter || isEpisodeInTargetRange(ep, episodeFrom, episodeTo)) {
          covered.add(ep);
        }
      }
    }

    if (chosen.length === 0) continue;

    chosen.sort((a, b) => {
      const aTargets = a.info.episodes.filter((ep) =>
        hasEpisodeFilter ? isEpisodeInTargetRange(ep, episodeFrom, episodeTo) : true
      );
      const bTargets = b.info.episodes.filter((ep) =>
        hasEpisodeFilter ? isEpisodeInTargetRange(ep, episodeFrom, episodeTo) : true
      );
      const aMin = Math.min(...(aTargets.length > 0 ? aTargets : a.info.episodes));
      const bMin = Math.min(...(bTargets.length > 0 ? bTargets : b.info.episodes));
      if (aMin !== bMin) return aMin - bMin;
      return a.candidate.index - b.candidate.index;
    });

    const sortedCovered = Array.from(covered).sort((a, b) => a - b);
    const maxEp = sortedCovered[sortedCovered.length - 1] ?? 0;
    const expectedUpper =
      episodeTo !== undefined
        ? episodeTo
        : episodeCountHint &&
            episodeCountHint >= maxEp &&
            seasonNumber === (requestedSeason ?? 1) &&
            episodeCountHint <= MAX_EPISODE_NUMBER
          ? episodeCountHint
          : maxEp;
    const missingEpisodes = findMissingEpisodes(covered, expectedUpper).filter(
      (ep) => ep >= minEpBound && (episodeTo === undefined || ep <= episodeTo)
    );
    const rangesText = formatEpisodeRanges(sortedCovered);
    const shareLinkCount = chosen.filter((e) => e.candidate.sourceType === "pan115").length;
    const offlineLinkCount = chosen.length - shareLinkCount;

    const notes: string[] = [];
    if (reuseNote) notes.push(reuseNote);
    if (chosen.length > 1) {
      notes.push(`已自动从 ${withEpisodes.length} 条零散链接中去重拼装 ${chosen.length} 条，统一存入同一目录`);
    }
    if (missingEpisodes.length > 0) {
      const preview = missingEpisodes.slice(0, 6).map((ep) => `E${String(ep).padStart(2, "0")}`).join(", ");
      const suffix = missingEpisodes.length > 6 ? ` 等共 ${missingEpisodes.length} 集` : "";
      notes.push(`可能缺集：${preview}${suffix}`);
    }

    packs.push({
      packId,
      seasonNumber,
      seasonLabel: `第 ${seasonNumber} 季`,
      packMode: chosen.length > 1 ? "assembled_scattered" : "partial_single",
      recommendedFolderPath: folderPath,
      displayFolderPath,
      existingTargetCid: remembered?.targetCid,
      reusingExistingFolder: Boolean(remembered),
      episodeFrom,
      episodeTo,
      coverageLabel:
        missingEpisodes.length === 0
          ? `${rangesText} (共 ${sortedCovered.length} 集)`
          : `${rangesText} (已覆盖 ${sortedCovered.length} 集)`,
      coveredEpisodeCount: sortedCovered.length,
      missingEpisodes,
      candidateIndices: chosen.map((e) => e.candidate.index),
      candidateIds: chosen.map((e) => e.candidate.id),
      shareLinkCount,
      offlineLinkCount,
      notes
    });
  }

  if (multiSeasonEntries.length > 0) {
    const best = [...multiSeasonEntries].sort(preferCompleteCandidate)[0]!;
    const isShare = best.candidate.sourceType === "pan115";
    const rememberedMulti = rememberedFolders?.get(0);
    const multiRelPath = rememberedMulti?.relativeFolderPath || `/${safeTitle}`;
    const multiDisplayPath = rememberedMulti
      ? rememberedMulti.folderPath
      : buildDisplayFolderPath(`/${safeTitle}`, defaultRootLabel);
    const sLabel =
      best.info.seasons.length > 1
        ? `S${padSeason(best.info.seasons[0]!)}-S${padSeason(best.info.seasons[best.info.seasons.length - 1]!)}`
        : "全季";
    packs.push({
      packId: "multi-season-1",
      seasonNumber: 0,
      seasonLabel: `多季合集 (${sLabel})`,
      packMode: "multi_season_bundle",
      recommendedFolderPath: multiRelPath,
      displayFolderPath: multiDisplayPath,
      existingTargetCid: rememberedMulti?.targetCid,
      reusingExistingFolder: Boolean(rememberedMulti),
      coverageLabel: `多季合集 (${sLabel})`,
      missingEpisodes: [],
      candidateIndices: [best.candidate.index],
      candidateIds: [best.candidate.id],
      shareLinkCount: isShare ? 1 : 0,
      offlineLinkCount: isShare ? 0 : 1,
      notes: [
        ...(rememberedMulti
          ? [`将续传至已有 115 目录 ${rememberedMulti.folderPath}，不会重复新建`]
          : []),
        "多季打包资源将单独存放在剧集根目录，不混入单季分集统计"
      ]
    });
  }

  return packs;
}
