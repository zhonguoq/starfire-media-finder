import type { FetchLike } from "../metadata/tmdb.js";
import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { RawProviderItem, ResourceSourceType } from "../types.js";
import {
  normalizeSearchKeyword,
  type SearchProvider,
  type SearchProviderContext
} from "./pansou.js";

const DEFAULT_TIMEOUT_MS = 9_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RSS_ITEMS = 40;
const MAX_EZTV_PAGES = 3;
const MAX_KNABEN_QUERIES = 4;

const BTIH_HEX_RE = /^[a-fA-F0-9]{40}$/;
const BTIH_BASE32_RE = /^[A-Z2-7]{32}$/i;
const ZERO_HASH_RE = /^0{40}$/;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const JP_KANA_RE = /[\u3040-\u30ff]/;
const ANIME_SIGNAL_RE = /动画|动漫|新番|番剧|ova|oad|剧场版|anime|re[:：]/i;

function hasControlOrWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return /\s/.test(text);
}

const PUBLIC_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://open.demonii.com:1337/announce"
];

function isValidInfoHash(raw?: string): string | undefined {
  const hash = (raw ?? "").trim();
  if (!hash || ZERO_HASH_RE.test(hash)) return undefined;
  if (BTIH_HEX_RE.test(hash) || BTIH_BASE32_RE.test(hash)) {
    return hash.toLowerCase();
  }
  return undefined;
}

function buildMagnetUri(infoHash: string, displayName: string): string {
  const params = new URLSearchParams();
  params.set("dn", displayName.slice(0, 200));
  for (const tr of PUBLIC_TRACKERS) {
    params.append("tr", tr);
  }
  return `magnet:?xt=urn:btih:${infoHash}&${params.toString()}`;
}

function isValidMagnetUrl(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed.toLowerCase().startsWith("magnet:?")) return undefined;
  if (hasControlOrWhitespace(trimmed)) return undefined;
  const match = trimmed.match(/xt=urn:btih:([a-zA-Z0-9]{32,40})(?:&|$)/i);
  if (!match?.[1] || !isValidInfoHash(match[1])) return undefined;
  return trimmed;
}

function assertNoRedirect(providerName: string, res: Response): void {
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${providerName} unexpected redirect (HTTP ${res.status}) blocked by SSRF guard`);
  }
}

function hasJapaneseOrAnimeSignal(keywords: string[], context?: SearchProviderContext): boolean {
  const orig = context?.originalTitle ?? "";
  if (JP_KANA_RE.test(orig) || ANIME_SIGNAL_RE.test(orig)) return true;
  if (context?.aliases?.some((a) => JP_KANA_RE.test(a) || ANIME_SIGNAL_RE.test(a))) return true;
  if (keywords.some((k) => JP_KANA_RE.test(k) || ANIME_SIGNAL_RE.test(k))) return true;
  // Kanji-only Japanese anime titles often have a CJK originalTitle differing from canonicalTitle
  // (e.g. originalTitle "呪術廻戦" vs canonicalTitle "咒术回战", "無職転生" vs "无职转生").
  const canon = (context?.canonicalTitle ?? "").trim();
  if (orig.trim() && canon && CJK_RE.test(orig) && orig.trim() !== canon) return true;
  return false;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&amp;/g, "&")
    .trim();
}

function extractXmlTag(block: string, tagName: string): string | undefined {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, "i"));
  return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
}

function parseHumanSizeToBytes(raw?: string): number | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB|B)$/i);
  if (!match?.[1] || !match?.[2]) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = match[2].toUpperCase();
  const mult =
    unit === "TIB"
      ? 1024 ** 4
      : unit === "GIB"
        ? 1024 ** 3
        : unit === "MIB"
          ? 1024 ** 2
          : unit === "KIB"
            ? 1024
            : unit === "TB"
              ? 1000 ** 4
              : unit === "GB"
                ? 1000 ** 3
                : unit === "MB"
                  ? 1000 ** 2
                  : unit === "KB"
                    ? 1000
                    : 1;
  return Math.round(num * mult);
}

function parseUnixTimestampToIso(raw?: string | number): string | undefined {
  const sec = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return undefined;
  try {
    return new Date(sec * 1000).toISOString().slice(0, 10);
  } catch {
    return undefined;
  }
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

async function readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  const contentLenHeader = res.headers.get("content-length");
  if (contentLenHeader) {
    const parsedLen = Number(contentLenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`Provider response rejected: Content-Length ${parsedLen} exceeds ${maxBytes} bytes`);
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Provider response rejected: body exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)), total).toString("utf8");
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`Provider response rejected: body exceeded ${maxBytes} bytes`);
  }
  return Buffer.from(ab).toString("utf8");
}

function pickLatinTitle(keywords: string[], context?: SearchProviderContext): string | undefined {
  const candidates = [
    context?.originalTitle,
    ...(context?.aliases ?? []),
    context?.canonicalTitle,
    ...keywords
  ];
  for (const raw of candidates) {
    const cleaned = raw ? normalizeSearchKeyword(raw) : "";
    if (!cleaned) continue;
    if (!CJK_RE.test(cleaned)) {
      return cleaned;
    }
  }
  const fallback = keywords[0] ? normalizeSearchKeyword(keywords[0]) : "";
  return fallback || undefined;
}

function pickCjkTitle(keywords: string[], context?: SearchProviderContext): string | undefined {
  const candidates = [
    context?.canonicalTitle,
    ...(context?.aliases ?? []),
    ...keywords
  ];
  for (const raw of candidates) {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) continue;
    if (CJK_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function padSeason(s: number): string {
  return String(s).padStart(2, "0");
}

export interface DirectMagnetProviderOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * ApiBay (The Pirate Bay public JSON API): IMDB-first exact lookup with keyword fallback.
 */
export class ApiBayProvider implements SearchProvider {
  public readonly name = "apibay";
  public readonly queryMode = "single-context" as const;
  public readonly producedSourceTypes: ResourceSourceType[] = ["magnet"];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: DirectMagnetProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async queryApiBay(q: string): Promise<RawProviderItem[]> {
    const url = `https://apibay.org/q.php?q=${encodeURIComponent(q)}`;
    assertSafeOutboundUrl(url, {
      allowedExactHosts: ["apibay.org"],
      allowedHostSuffixes: []
    });

    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "starfire-media-finder/1.3.0" },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    assertNoRedirect("ApiBay", res);
    if (!res.ok) {
      throw new Error(`ApiBay returned HTTP ${res.status}`);
    }
    const text = await readResponseTextWithLimit(res, MAX_RESPONSE_BYTES);
    const data = JSON.parse(text) as unknown;
    if (!Array.isArray(data)) return [];

    const items: RawProviderItem[] = [];
    for (const row of data) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      if (String(rec.id ?? "") === "0") continue;
      const title = typeof rec.name === "string" ? rec.name.trim() : "";
      const hash = isValidInfoHash(typeof rec.info_hash === "string" ? rec.info_hash : undefined);
      if (!title || !hash) continue;
      const sizeBytes = parsePositiveInt(rec.size);
      const seeders = parsePositiveInt(rec.seeders);
      const updatedAt = parseUnixTimestampToIso(
        typeof rec.added === "string" || typeof rec.added === "number" ? rec.added : undefined
      );
      items.push({
        provider: this.name,
        title,
        url: buildMagnetUri(hash, title),
        sourceType: "magnet",
        sizeBytes: sizeBytes && sizeBytes > 0 ? sizeBytes : undefined,
        seeders,
        updatedAt,
        channel: "apibay"
      });
    }
    return items;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const imdbId = context?.imdbId && /^tt\d{5,12}$/i.test(context.imdbId)
      ? context.imdbId.toLowerCase()
      : undefined;

    if (imdbId) {
      const byImdb = await this.queryApiBay(imdbId);
      if (byImdb.length > 0) return byImdb;
    }

    const fallbackKw = pickLatinTitle(keywords, context);
    if (!fallbackKw) return [];
    return this.queryApiBay(fallbackKw);
  }
}

/**
 * EZTV public JSON API: TV/series IMDB lookup with bounded smart pagination (max 3 pages)
 * so older seasons (e.g., S01-S08 of a 14-season show) are still recalled.
 */
export class EztvProvider implements SearchProvider {
  public readonly name = "eztv";
  public readonly queryMode = "single-context" as const;
  public readonly producedSourceTypes: ResourceSourceType[] = ["magnet"];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: DirectMagnetProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(_keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    if (!context?.imdbId || context.mediaType === "movie") return [];
    const match = context.imdbId.match(/^tt(\d{5,12})$/i);
    if (!match?.[1]) return [];
    const numericId = match[1];

    const targetMinSeason = context.season ?? context.seasonFrom;
    const items: RawProviderItem[] = [];
    let totalCount = 0;
    let minSeasonSeen = Number.POSITIVE_INFINITY;

    for (let page = 1; page <= MAX_EZTV_PAGES; page += 1) {
      const url = `https://eztvx.to/api/get-torrents?imdb_id=${numericId}&limit=100&page=${page}`;
      assertSafeOutboundUrl(url, {
        allowedExactHosts: ["eztvx.to"],
        allowedHostSuffixes: []
      });

      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "starfire-media-finder/1.3.0" },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      assertNoRedirect("EZTV", res);
      if (!res.ok) {
        if (page === 1) throw new Error(`EZTV returned HTTP ${res.status}`);
        break;
      }

      const text = await readResponseTextWithLimit(res, MAX_RESPONSE_BYTES);
      const payload = JSON.parse(text) as {
        torrents_count?: number | string;
        torrents?: Array<Record<string, unknown>>;
      };
      if (page === 1) {
        totalCount = parsePositiveInt(payload.torrents_count) ?? 0;
      }
      const rows = Array.isArray(payload.torrents) ? payload.torrents : [];
      if (rows.length === 0) break;

      for (const row of rows) {
        const title = typeof row.title === "string" ? row.title.trim() : "";
        if (!title) continue;
        const magnetRaw = typeof row.magnet_url === "string" ? row.magnet_url : undefined;
        const hash = isValidInfoHash(typeof row.hash === "string" ? row.hash : undefined);
        const urlResolved = isValidMagnetUrl(magnetRaw) ?? (hash ? buildMagnetUri(hash, title) : undefined);
        if (!urlResolved) continue;

        const seasonNum = parsePositiveInt(row.season);
        if (seasonNum && seasonNum > 0 && seasonNum < minSeasonSeen) {
          minSeasonSeen = seasonNum;
        }
        const sizeBytes = parsePositiveInt(row.size_bytes);
        const seeders = parsePositiveInt(row.seeds);
        const updatedAt = parseUnixTimestampToIso(
          typeof row.date_released_unix === "number" || typeof row.date_released_unix === "string"
            ? row.date_released_unix
            : undefined
        );
        items.push({
          provider: this.name,
          title,
          url: urlResolved,
          sourceType: "magnet",
          sizeBytes: sizeBytes && sizeBytes > 0 ? sizeBytes : undefined,
          seeders,
          updatedAt,
          channel: "eztv"
        });
      }

      const hasMorePages = totalCount > page * 100 && rows.length >= 100;
      const needOlderSeasons =
        targetMinSeason !== undefined &&
        (!Number.isFinite(minSeasonSeen) || targetMinSeason < minSeasonSeen);
      if (!hasMorePages || !needOlderSeasons) {
        break;
      }
    }

    return items;
  }
}

/**
 * Knaben public aggregator API: fast multi-tracker magnet search with safe filtering.
 */
export class KnabenProvider implements SearchProvider {
  public readonly name = "knaben";
  public readonly queryMode = "single-context" as const;
  public readonly producedSourceTypes: ResourceSourceType[] = ["magnet"];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: DirectMagnetProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private buildQueries(baseTitle: string, context?: SearchProviderContext): string[] {
    const queries: string[] = [baseTitle];
    if (context?.season !== undefined && context.season >= 1 && context.season <= 30) {
      queries.push(`${baseTitle} S${padSeason(context.season)}`);
    } else if (
      context?.seasonFrom !== undefined &&
      context?.seasonTo !== undefined &&
      context.seasonTo >= context.seasonFrom
    ) {
      const span = context.seasonTo - context.seasonFrom + 1;
      queries.push(`${baseTitle} COMPLETE`);
      if (span <= 3) {
        for (let s = context.seasonFrom; s <= context.seasonTo; s += 1) {
          queries.push(`${baseTitle} S${padSeason(s)}`);
        }
      } else {
        // Wide multi-season span: sample start and midpoint/end within the 4-request hard cap
        const mid = Math.floor((context.seasonFrom + context.seasonTo) / 2);
        queries.push(`${baseTitle} S${padSeason(context.seasonFrom)}`);
        if (mid !== context.seasonFrom) {
          queries.push(`${baseTitle} S${padSeason(mid)}`);
        }
      }
    }
    return Array.from(new Set(queries)).slice(0, MAX_KNABEN_QUERIES);
  }

  private async queryOnce(query: string): Promise<RawProviderItem[]> {
    const endpoint = "https://api.knaben.org/v1";
    assertSafeOutboundUrl(endpoint, {
      allowedExactHosts: ["api.knaben.org"],
      allowedHostSuffixes: []
    });

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "starfire-media-finder/1.3.0"
      },
      body: JSON.stringify({
        search_field: "title",
        query,
        order_by: "seeders",
        order_direction: "desc",
        size: 30,
        hide_unsafe: true,
        hide_xxx: true
      }),
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    assertNoRedirect("Knaben", res);
    if (!res.ok) {
      throw new Error(`Knaben returned HTTP ${res.status}`);
    }
    const text = await readResponseTextWithLimit(res, MAX_RESPONSE_BYTES);
    const payload = JSON.parse(text) as { hits?: Array<Record<string, unknown>> };
    const hits = Array.isArray(payload.hits) ? payload.hits : [];

    const items: RawProviderItem[] = [];
    for (const hit of hits) {
      const title = typeof hit.title === "string" ? hit.title.trim() : "";
      if (!title) continue;
      const hash = isValidInfoHash(typeof hit.hash === "string" ? hit.hash : undefined);
      const magnet =
        isValidMagnetUrl(typeof hit.magnetUrl === "string" ? hit.magnetUrl : undefined) ??
        (hash ? buildMagnetUri(hash, title) : undefined);
      if (!magnet) continue;

      const sizeBytes = parsePositiveInt(hit.bytes);
      const liveSeeders = parsePositiveInt(hit.liveSeeders);
      const seeders = liveSeeders ?? parsePositiveInt(hit.seeders);
      const dateStr = typeof hit.date === "string" ? hit.date.slice(0, 10) : undefined;
      items.push({
        provider: this.name,
        title,
        url: magnet,
        sourceType: "magnet",
        sizeBytes: sizeBytes && sizeBytes > 0 ? sizeBytes : undefined,
        seeders,
        updatedAt: dateStr,
        channel: typeof hit.tracker === "string" ? hit.tracker : "knaben"
      });
    }
    return items;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const baseTitle = pickLatinTitle(keywords, context);
    if (!baseTitle) return [];
    const queries = this.buildQueries(baseTitle, context);
    if (queries.length === 1) {
      return this.queryOnce(queries[0]!);
    }

    const settled = await Promise.allSettled(queries.map((q) => this.queryOnce(q)));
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
 * Nyaa.si RSS provider: pure regex XML parsing (zero XML library, zero XXE risk).
 */
export class NyaaRssProvider implements SearchProvider {
  public readonly name = "nyaa";
  public readonly queryMode = "single-context" as const;
  public readonly producedSourceTypes: ResourceSourceType[] = ["magnet"];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: DirectMagnetProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const mediaType = context?.mediaType ?? "unknown";
    if (mediaType !== "anime" && mediaType !== "unknown" && !hasJapaneseOrAnimeSignal(keywords, context)) {
      return [];
    }

    const q = pickLatinTitle(keywords, context);
    if (!q) return [];

    const url = `https://nyaa.si/?page=rss&q=${encodeURIComponent(q)}&c=1_0&f=0&s=seeders&o=desc`;
    assertSafeOutboundUrl(url, {
      allowedExactHosts: ["nyaa.si"],
      allowedHostSuffixes: []
    });

    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/rss+xml, application/xml, text/xml", "User-Agent": "starfire-media-finder/1.3.0" },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    assertNoRedirect("Nyaa RSS", res);
    if (!res.ok) {
      throw new Error(`Nyaa RSS returned HTTP ${res.status}`);
    }

    const xml = await readResponseTextWithLimit(res, MAX_RESPONSE_BYTES);
    const items: RawProviderItem[] = [];
    const blocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];

    for (const block of blocks.slice(0, MAX_RSS_ITEMS)) {
      const title = extractXmlTag(block, "title");
      const hash = isValidInfoHash(extractXmlTag(block, "nyaa:infoHash"));
      if (!title || !hash) continue;
      const seeders = parsePositiveInt(extractXmlTag(block, "nyaa:seeders"));
      const sizeRaw = extractXmlTag(block, "nyaa:size");
      const sizeBytes = parseHumanSizeToBytes(sizeRaw);
      const pubDate = extractXmlTag(block, "pubDate");
      let updatedAt: string | undefined;
      if (pubDate) {
        const ms = Date.parse(pubDate);
        if (Number.isFinite(ms)) updatedAt = new Date(ms).toISOString().slice(0, 10);
      }
      items.push({
        provider: this.name,
        title,
        url: buildMagnetUri(hash, title),
        sourceType: "magnet",
        sizeBytes,
        seeders,
        updatedAt,
        channel: "nyaa"
      });
    }
    return items;
  }
}

/**
 * Mikan Project (蜜柑计划) RSS provider: Chinese-subtitled anime magnet recall.
 */
export class MikanRssProvider implements SearchProvider {
  public readonly name = "mikan";
  public readonly queryMode = "single-context" as const;
  public readonly producedSourceTypes: ResourceSourceType[] = ["magnet"];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: DirectMagnetProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const mediaType = context?.mediaType ?? "unknown";
    if (mediaType === "movie") return [];
    const cjkQuery = pickCjkTitle(keywords, context);
    if (!cjkQuery) return [];
    if (mediaType === "tv" && !hasJapaneseOrAnimeSignal(keywords, context)) {
      return [];
    }

    const url = `https://mikanani.me/RSS/Search?searchstr=${encodeURIComponent(cjkQuery)}`;
    assertSafeOutboundUrl(url, {
      allowedExactHosts: ["mikanani.me"],
      allowedHostSuffixes: []
    });

    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/rss+xml, application/xml, text/xml", "User-Agent": "starfire-media-finder/1.3.0" },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    assertNoRedirect("Mikan RSS", res);
    if (!res.ok) {
      throw new Error(`Mikan RSS returned HTTP ${res.status}`);
    }

    const xml = await readResponseTextWithLimit(res, MAX_RESPONSE_BYTES);
    const items: RawProviderItem[] = [];
    const blocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];

    for (const block of blocks.slice(0, MAX_RSS_ITEMS)) {
      const title = extractXmlTag(block, "title");
      const link = extractXmlTag(block, "link") ?? "";
      const enclosureMatch = block.match(/<enclosure[^>]*\burl=["']([^"']+)["'][^>]*>/i);
      const enclosureUrl = enclosureMatch?.[1] ?? "";
      const hashMatch =
        link.match(/\/Episode\/([a-fA-F0-9]{40})/i) ??
        enclosureUrl.match(/\/([a-fA-F0-9]{40})\.torrent/i);
      const hash = isValidInfoHash(hashMatch?.[1]);
      if (!title || !hash) continue;

      const contentLength = extractXmlTag(block, "contentLength");
      const lengthAttr = block.match(/<enclosure[^>]*\blength=["'](\d+)["']/i)?.[1];
      const sizeBytes = parsePositiveInt(contentLength ?? lengthAttr);
      const pubDate = extractXmlTag(block, "pubDate");
      let updatedAt: string | undefined;
      if (pubDate) {
        const ms = Date.parse(pubDate);
        if (Number.isFinite(ms)) updatedAt = new Date(ms).toISOString().slice(0, 10);
      }
      items.push({
        provider: this.name,
        title,
        url: buildMagnetUri(hash, title),
        sourceType: "magnet",
        sizeBytes: sizeBytes && sizeBytes > 0 ? sizeBytes : undefined,
        updatedAt,
        channel: "mikan"
      });
    }
    return items;
  }
}

export function createDirectMagnetProviders(
  fetchImpl?: FetchLike,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): SearchProvider[] {
  const opts: DirectMagnetProviderOptions = { fetchImpl, timeoutMs };
  return [
    new KnabenProvider(opts),
    new ApiBayProvider(opts),
    new EztvProvider(opts),
    new NyaaRssProvider(opts),
    new MikanRssProvider(opts)
  ];
}
