import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { SecretStore } from "../security/keychain.js";
import type { MediaMetadata } from "../types.js";
import { TtlCache } from "../utils/cache.js";
import { formatNetworkError } from "../utils/http.js";
import type { FetchLike } from "./tmdb.js";

export interface BangumiClientOptions {
  userAgent: string;
  secretStore: SecretStore;
  fetchImpl?: FetchLike;
  cacheTtlMs?: number;
  timeoutMs?: number;
  baseUrl?: string;
}

interface BangumiSubjectItem {
  id: number;
  name: string;
  name_cn?: string;
  platform?: string;
  summary?: string;
  date?: string;
  eps?: number;
  rating?: { score?: number; total?: number; rank?: number };
  images?: { common?: string; medium?: string; large?: string };
}

interface BangumiSearchResponse {
  data?: BangumiSubjectItem[];
}

export function validateBangumiUserAgent(ua: string): void {
  const trimmed = ua.trim();
  const forbiddenDefault = /^(?:curl|node|undici|axios|python-requests|mozilla\/5\.0)/i;
  if (!trimmed || trimmed.length < 10 || forbiddenDefault.test(trimmed) || !trimmed.includes("/")) {
    throw new Error(
      `Bangumi API v0 requires a custom User-Agent (developer/app/version (url)); got "${ua}"`
    );
  }
}

export function scoreBangumiSubject(item: BangumiSubjectItem, query: string): number {
  const qNorm = query.trim().toLowerCase();
  const cnNorm = (item.name_cn ?? "").trim().toLowerCase();
  const origNorm = (item.name ?? "").trim().toLowerCase();

  let score = 0;

  // Exact match on Chinese or original title wins decisively over partial/alias matches
  if (qNorm.length > 0 && (cnNorm === qNorm || origNorm === qNorm)) {
    score += 100;
  } else if (
    qNorm.length >= 2 &&
    ((cnNorm.length >= 2 && (cnNorm.startsWith(qNorm) || qNorm.includes(cnNorm))) ||
      (origNorm.length >= 2 && (origNorm.startsWith(qNorm) || qNorm.includes(origNorm))))
  ) {
    score += 10;
  }

  // Popularity weight (log-scaled vote count separates canonical flagship series from obscure spin-offs)
  const totalVotes = Math.max(0, item.rating?.total ?? 0);
  score += Math.log10(1 + totalVotes) * 12;

  // Quality & Bangumi rank weight
  const ratingScore = Math.max(0, item.rating?.score ?? 0);
  score += ratingScore * 2;
  const rank = item.rating?.rank ?? 0;
  if (rank > 0 && rank <= 500) {
    score += 6;
  } else if (rank > 500 && rank <= 2000) {
    score += 3;
  }

  // Respect explicit movie/OVA/OAD queries without false-matching words like "Supernova" or "Cross Road"
  const wantsSpecial = /(?:剧场版|电影|\b(?:ova|oad|sp|film|movie)\b)/i.test(query);
  if (wantsSpecial) {
    if (item.platform === "剧场版" || item.platform === "OVA" || /剧场版|\b(?:film|ova|oad)\b/i.test(`${cnNorm} ${origNorm}`)) {
      score += 25;
    }
  } else if (item.platform === "TV") {
    score += 8;
  }

  return Number(score.toFixed(3));
}

export class BangumiClient {
  private readonly cache: TtlCache<MediaMetadata[]>;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(private readonly options: BangumiClientOptions) {
    validateBangumiUserAgent(options.userAgent);
    this.cache = new TtlCache<MediaMetadata[]>(options.cacheTtlMs ?? 15 * 60 * 1000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.baseUrl = options.baseUrl ?? "https://api.bgm.tv/v0";
  }

  async searchAnime(query: string): Promise<MediaMetadata[]> {
    const cacheKey = `bgm:${query.toLowerCase()}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const url = `${this.baseUrl}/search/subjects?limit=20`;
    assertSafeOutboundUrl(url, { allowedHostSuffixes: ["api.bgm.tv"] });

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": this.options.userAgent
    };

    const pat = await this.options.secretStore.getSecret("BGM_PAT");
    if (pat) {
      headers.Authorization = `Bearer ${pat}`;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          keyword: query,
          sort: "match",
          filter: { type: [2] } // 2 = Anime
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err) {
      throw new Error(`Bangumi API v0 network error: ${formatNetworkError(err)}`);
    }

    if (res.status === 403) {
      throw new Error(
        "Bangumi API v0 returned HTTP 403 (forbidden). Verify your custom User-Agent or PAT permissions."
      );
    }
    if (!res.ok) {
      throw new Error(`Bangumi API v0 request failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as BangumiSearchResponse;
    const ranked = [...(payload.data ?? [])].sort(
      (a, b) => scoreBangumiSubject(b, query) - scoreBangumiSubject(a, query)
    );

    const mapped: MediaMetadata[] = ranked.slice(0, 5).map((item) => {
      const title = item.name_cn?.trim() || item.name;
      const originalTitle = item.name;
      const year = item.date && /^\d{4}/.test(item.date) ? Number(item.date.slice(0, 4)) : undefined;
      const aliases = Array.from(new Set([title, originalTitle, query.trim()].filter(Boolean)));
      return {
        provider: "bangumi",
        externalId: `bgm:${item.id}`,
        mediaType: "anime",
        title,
        originalTitle,
        aliases,
        year,
        overview: item.summary ?? "",
        posterUrl: item.images?.common ?? item.images?.medium ?? item.images?.large,
        rating:
          typeof item.rating?.score === "number"
            ? Number(item.rating.score.toFixed(1))
            : undefined,
        episodeCount: item.eps,
        attribution: "Metadata provided by Bangumi (https://bgm.tv/)."
      };
    });

    this.cache.set(cacheKey, mapped);
    return mapped;
  }
}
