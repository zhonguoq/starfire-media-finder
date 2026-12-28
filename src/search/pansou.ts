import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { FetchLike } from "../metadata/tmdb.js";
import type { MediaType, RawProviderItem, ResourceSourceType } from "../types.js";

export interface SearchProviderContext {
  imdbId?: string;
  mediaType?: MediaType;
  year?: number;
  season?: number;
  seasonFrom?: number;
  seasonTo?: number;
  canonicalTitle?: string;
  originalTitle?: string;
  aliases?: string[];
  cloudTypes?: string[];
  forceRefresh?: boolean;
}

export interface SearchProvider {
  readonly name: string;
  readonly isDemo?: boolean;
  readonly queryMode?: "per-keyword" | "single-context";
  readonly producedSourceTypes?: ResourceSourceType[];
  search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]>;
}

export function mapSourceFilterToPanSouCloudTypes(
  sourceFilter?: ResourceSourceType[]
): string[] | undefined {
  if (!sourceFilter || sourceFilter.length === 0) return undefined;
  const mapped: string[] = [];
  for (const s of sourceFilter) {
    if (s === "pan115") mapped.push("115");
    else if (s === "baidu") mapped.push("baidu");
    else if (s === "magnet") mapped.push("magnet");
    else if (s === "ed2k") mapped.push("ed2k");
    else if (s === "quark") mapped.push("quark");
  }
  const unique = Array.from(new Set(mapped));
  return unique.length > 0 ? unique : undefined;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

export function normalizeSearchKeyword(kw: string): string {
  return kw
    .replace(/['’`]/g, "")
    .replace(/[:：]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Selects up to 2 distinct keywords for PanSou bilingual recall:
 * always includes the primary keyword, plus at most 1 distinct opposite-script
 * counterpart (e.g. CJK primary + Latin original title) so overseas magnet
 * plugins (nyaa, thepiratebay) receive searchable English/romaji queries.
 */
export function selectPanSouKeywords(keywords: string[]): string[] {
  const cleaned = keywords.map((k) => k.trim()).filter(Boolean);
  if (cleaned.length === 0) return [];
  const primary = cleaned[0]!;
  const primaryHasCjk = CJK_CHAR_RE.test(primary);
  const primaryNorm = normalizeSearchKeyword(primary).toLowerCase();

  for (const alt of cleaned.slice(1)) {
    const altHasCjk = CJK_CHAR_RE.test(alt);
    if (altHasCjk === primaryHasCjk) continue;
    const altClean = normalizeSearchKeyword(alt) || alt;
    if (altClean.toLowerCase() !== primaryNorm) {
      return [primary, altClean];
    }
  }
  return [primary];
}

export interface PanSouProviderOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

interface PanSouRawLink {
  url?: string;
  link?: string;
  note?: string;
  title?: string;
  name?: string;
  password?: string;
  pwd?: string;
  code?: string;
  datetime?: string;
  time?: string;
  channel?: string;
  source?: string;
  size?: string | number;
  file_count?: number;
  files?: string[];
  type?: string;
}

interface PanSouApiResponse {
  code?: number;
  message?: string;
  data?: {
    total?: number;
    merged_by_type?: Record<string, PanSouRawLink[]>;
    results?: Array<{
      title?: string;
      channel?: string;
      datetime?: string;
      links?: Array<{ type?: string; url?: string; password?: string }>;
    }>;
  };
}

export function detectSourceType(url: string, hintType?: string): ResourceSourceType {
  const lowerHint = (hintType ?? "").toLowerCase();
  const lowerUrl = url.toLowerCase();

  if (lowerHint.includes("115") || /https?:\/\/(?:115|anxia|115cdn)\.com\//i.test(lowerUrl)) {
    return "pan115";
  }
  if (lowerHint.includes("baidu") || /https?:\/\/pan\.baidu\.com\//i.test(lowerUrl)) {
    return "baidu";
  }
  if (lowerHint.includes("magnet") || lowerUrl.startsWith("magnet:?")) {
    return "magnet";
  }
  if (lowerHint.includes("ed2k") || lowerUrl.startsWith("ed2k://")) {
    return "ed2k";
  }
  if (lowerHint.includes("quark") || /https?:\/\/pan\.quark\.cn\//i.test(lowerUrl)) {
    return "quark";
  }
  return "other";
}

export function extractCodeFromUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const code = (parsed.searchParams.get("pwd") ?? parsed.searchParams.get("password") ?? "").trim();
    if (!code) return undefined;
    // Truncate at first non-alphanumeric char to strip HTML entities or trailing punctuation (e.g. "GWEB&amp;" -> "GWEB")
    const cleaned = code.replace(/[^A-Za-z0-9].*$/, "");
    return cleaned.length > 0 && cleaned.length <= 16 ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

export function parsePanSouResponse(payload: PanSouApiResponse, providerName = "pansou"): RawProviderItem[] {
  const items: RawProviderItem[] = [];
  const data = payload?.data;
  if (!data) {
    return items;
  }

  if (data.merged_by_type && typeof data.merged_by_type === "object") {
    for (const [bucketType, entries] of Object.entries(data.merged_by_type)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const url = (entry.url ?? entry.link ?? "").trim();
        if (!url) continue;
        const title = (entry.note ?? entry.title ?? entry.name ?? "").trim();
        if (!title) continue;
        const sizeBytes = typeof entry.size === "number" ? entry.size : undefined;
        const sizeLabel = typeof entry.size === "string" ? entry.size : undefined;
        const extractCode =
          (entry.password ?? entry.pwd ?? entry.code)?.trim() || extractCodeFromUrl(url) || undefined;
        items.push({
          provider: providerName,
          title,
          url,
          extractCode,
          sourceType: detectSourceType(url, entry.type ?? bucketType),
          sizeBytes,
          sizeLabel,
          fileCount: typeof entry.file_count === "number" ? entry.file_count : undefined,
          fileNames: Array.isArray(entry.files) ? entry.files : undefined,
          updatedAt: entry.datetime ?? entry.time,
          channel: entry.source ?? entry.channel
        });
      }
    }
  }

  if (Array.isArray(data.results)) {
    for (const group of data.results) {
      const groupTitle = (group.title ?? "").trim();
      if (!Array.isArray(group.links)) continue;
      for (const link of group.links) {
        const url = (link.url ?? "").trim();
        if (!url || !groupTitle) continue;
        items.push({
          provider: providerName,
          title: groupTitle,
          url,
          extractCode: link.password?.trim() || extractCodeFromUrl(url) || undefined,
          sourceType: detectSourceType(url, link.type),
          updatedAt: group.datetime,
          channel: group.channel
        });
      }
    }
  }

  return items;
}

export class PanSouProvider implements SearchProvider {
  public readonly name: string;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: PanSouProviderOptions & { name?: string }) {
    this.name = options.name ?? "pansou";
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 25_000;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const targetKeywords = selectPanSouKeywords(keywords);
    if (targetKeywords.length === 0) return [];

    const endpoint = `${this.baseUrl}/api/search`;
    const parsedBase = new URL(this.baseUrl);
    const normalizedHost = parsedBase.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isExplicitLoopback =
      normalizedHost === "localhost" || normalizedHost === "127.0.0.1" || normalizedHost === "::1";

    assertSafeOutboundUrl(endpoint, {
      allowedExactHosts: isExplicitLoopback ? [] : [parsedBase.hostname],
      allowedHostSuffixes: [],
      allowLocalHosts: isExplicitLoopback ? [parsedBase.hostname] : [],
      allowHttpForLocal: isExplicitLoopback
    });

    const queryOne = async (kw: string): Promise<RawProviderItem[]> => {
      const body: Record<string, unknown> = {
        kw,
        res: "merge"
      };
      if (context?.cloudTypes && context.cloudTypes.length > 0) {
        body.cloud_types = context.cloudTypes;
      }
      if (context?.forceRefresh) {
        body.refresh = true;
      }
      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs)
      });

      if (!res.ok) {
        throw new Error(`PanSou API returned HTTP ${res.status}`);
      }

      const payload = (await res.json()) as PanSouApiResponse;
      return parsePanSouResponse(payload, this.name);
    };

    if (targetKeywords.length === 1) {
      return queryOne(targetKeywords[0]!);
    }

    const settled = await Promise.allSettled(targetKeywords.map((kw) => queryOne(kw)));
    const items: RawProviderItem[] = [];
    let firstError: unknown;
    let successCount = 0;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        successCount += 1;
        items.push(...s.value);
      } else if (!firstError) {
        firstError = s.reason;
      }
    }
    if (successCount === 0 && firstError) {
      throw firstError;
    }
    return items;
  }
}

/**
 * Deterministic local demo provider used ONLY when PANSOU_BASE_URL is not configured.
 * Allows end-to-end verification of the MCP pipeline and MCP App UI without external network dependencies.
 */
export class DemoFixtureProvider implements SearchProvider {
  public readonly name = "demo-fixture";
  public readonly isDemo = true;

  async search(keywords: string[]): Promise<RawProviderItem[]> {
    const kw = (keywords[0] ?? "").trim();
    if (!kw) return [];

    const slug = encodeURIComponent(kw).slice(0, 24);
    const hashBase = Array.from(kw)
      .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 0x1234abcd)
      .toString(16)
      .padStart(8, "0")
      .repeat(5)
      .slice(0, 40);

    return [
      {
        provider: this.name,
        title: `${kw} 4K HDR10+ 2160p 中英双语字幕 REMUX 收藏版`,
        url: `magnet:?xt=urn:btih:${hashBase}&dn=${slug}_4K_REMUX`,
        sourceType: "magnet",
        sizeBytes: 38.6 * 1024 ** 3,
        sizeLabel: "38.6 GB",
        fileCount: 3,
        fileNames: [`${kw}.2160p.REMUX.mkv`, `${kw}.chs.eng.ass`],
        updatedAt: "2026-12-20"
      },
      {
        provider: this.name,
        title: `${kw} 1080p 蓝光压制 简中字幕 全集合集`,
        url: `https://pan.baidu.com/s/1DemoShare${hashBase.slice(0, 10)}`,
        extractCode: "sf88",
        sourceType: "baidu",
        sizeBytes: 14.2 * 1024 ** 3,
        sizeLabel: "14.2 GB",
        fileCount: 24,
        updatedAt: "2026-12-18"
      },
      {
        provider: this.name,
        title: `${kw} 1080p WEB-DL 国语/原声 双语`,
        url: `https://115.com/s/sw${hashBase.slice(0, 10)}`,
        extractCode: "115a",
        sourceType: "pan115",
        sizeBytes: 8.4 * 1024 ** 3,
        sizeLabel: "8.4 GB",
        fileCount: 12,
        updatedAt: "2026-12-15"
      }
    ];
  }
}
