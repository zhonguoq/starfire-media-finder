import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { SecretStore } from "../security/keychain.js";
import type { MediaMetadata, MediaType } from "../types.js";
import { TtlCache } from "../utils/cache.js";
import { formatNetworkError } from "../utils/http.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TmdbClientOptions {
  secretStore: SecretStore;
  fetchImpl?: FetchLike;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

interface TmdbSearchResultItem {
  id: number;
  media_type?: string;
  title?: string;
  original_title?: string;
  name?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
  vote_average?: number;
}

interface TmdbSearchResponse {
  results?: TmdbSearchResultItem[];
}

export class TmdbClient {
  private readonly cache: TtlCache<MediaMetadata[]>;
  private readonly imdbIdCache: TtlCache<string | null>;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;

  constructor(private readonly options: TmdbClientOptions) {
    this.cache = new TtlCache<MediaMetadata[]>(options.cacheTtlMs ?? 15 * 60 * 1000);
    this.imdbIdCache = new TtlCache<string | null>(options.cacheTtlMs ?? 15 * 60 * 1000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.baseUrl = options.baseUrl ?? "https://api.themoviedb.org/3";
  }

  private async fetchWithBackoff(url: string, headers: Record<string, string>): Promise<Response> {
    assertSafeOutboundUrl(url, { allowedHostSuffixes: ["api.themoviedb.org"] });

    let attempt = 0;
    while (true) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch (err) {
        throw new Error(`TMDB API network error: ${formatNetworkError(err)}`);
      }
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`TMDB API unexpected redirect (HTTP ${response.status}) blocked`);
      }
      if (response.status !== 429 || attempt >= this.maxRetries) {
        return response;
      }
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
      const delayMs =
        !Number.isNaN(retryAfterSeconds) && retryAfterSeconds > 0
          ? Math.min(retryAfterSeconds * 1000, 10_000)
          : Math.min(250 * 2 ** attempt, 4_000);
      attempt += 1;
      await this.sleep(delayMs);
    }
  }

  async search(query: string, mediaType: MediaType = "unknown", year?: number): Promise<MediaMetadata[]> {
    const cacheKey = `${mediaType}:${year ?? ""}:${query.toLowerCase()}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const bearer = await this.options.secretStore.getSecret("TMDB_BEARER_TOKEN");
    const apiKey = await this.options.secretStore.getSecret("TMDB_API_KEY");
    if (!bearer && !apiKey) {
      return [];
    }

    const endpoint =
      mediaType === "movie"
        ? "/search/movie"
        : mediaType === "tv"
          ? "/search/tv"
          : "/search/multi";

    const url = new URL(`${this.baseUrl}${endpoint}`);
    url.searchParams.set("query", query);
    url.searchParams.set("language", "zh-CN");
    url.searchParams.set("include_adult", "false");
    if (year) {
      if (endpoint === "/search/movie") url.searchParams.set("year", String(year));
      if (endpoint === "/search/tv") url.searchParams.set("first_air_date_year", String(year));
    }

    const headers: Record<string, string> = {
      Accept: "application/json"
    };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    } else if (apiKey) {
      url.searchParams.set("api_key", apiKey);
    }

    const res = await this.fetchWithBackoff(url.toString(), headers);
    if (!res.ok) {
      throw new Error(`TMDB API request failed with HTTP ${res.status}`);
    }

    const payload = (await res.json()) as TmdbSearchResponse;
    const rawItems = (payload.results ?? []).filter(
      (item) => !item.media_type || item.media_type === "movie" || item.media_type === "tv"
    );

    const mapped: MediaMetadata[] = rawItems.slice(0, 5).map((item) => {
      const resolvedType: MediaType =
        item.media_type === "tv" || endpoint === "/search/tv"
          ? "tv"
          : mediaType === "documentary"
            ? "documentary"
            : "movie";
      const title = item.title ?? item.name ?? query;
      const originalTitle = item.original_title ?? item.original_name ?? title;
      const dateStr = item.release_date ?? item.first_air_date;
      const parsedYear = dateStr && /^\d{4}/.test(dateStr) ? Number(dateStr.slice(0, 4)) : undefined;
      const aliases = Array.from(new Set([title, originalTitle, query.trim()].filter(Boolean)));

      return {
        provider: "tmdb",
        externalId: `tmdb:${resolvedType}:${item.id}`,
        mediaType: resolvedType,
        title,
        originalTitle,
        aliases,
        year: parsedYear,
        overview: item.overview ?? "",
        posterUrl: item.poster_path
          ? `https://image.tmdb.org/t/p/w342${item.poster_path}`
          : undefined,
        rating: typeof item.vote_average === "number" ? Number(item.vote_average.toFixed(1)) : undefined,
        attribution: "Metadata provided by TMDB (https://www.themoviedb.org/)."
      };
    });

    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  async fetchExternalImdbId(mediaType: "movie" | "tv", tmdbId: number): Promise<string | undefined> {
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return undefined;
    const cacheKey = `${mediaType}:${tmdbId}`;
    const cached = this.imdbIdCache.get(cacheKey);
    if (cached !== undefined) {
      return cached ?? undefined;
    }

    const bearer = await this.options.secretStore.getSecret("TMDB_BEARER_TOKEN");
    const apiKey = await this.options.secretStore.getSecret("TMDB_API_KEY");
    if (!bearer && !apiKey) {
      return undefined;
    }

    const url = new URL(`${this.baseUrl}/${mediaType}/${tmdbId}/external_ids`);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    } else if (apiKey) {
      url.searchParams.set("api_key", apiKey);
    }

    try {
      const res = await this.fetchWithBackoff(url.toString(), headers);
      if (!res.ok) {
        return undefined;
      }
      const payload = (await res.json()) as { imdb_id?: unknown };
      const rawImdb = typeof payload?.imdb_id === "string" ? payload.imdb_id.trim() : "";
      const valid = /^tt\d{5,12}$/i.test(rawImdb) ? rawImdb.toLowerCase() : null;
      this.imdbIdCache.set(cacheKey, valid);
      return valid ?? undefined;
    } catch {
      return undefined;
    }
  }

  async enrichImdbId(meta: MediaMetadata): Promise<MediaMetadata> {
    if (meta.imdbId) return meta;
    const match = meta.externalId.match(/^tmdb:(movie|tv):(\d+)$/);
    if (!match?.[1] || !match[2]) return meta;
    const mediaType = match[1] as "movie" | "tv";
    const tmdbId = Number(match[2]);
    const imdbId = await this.fetchExternalImdbId(mediaType, tmdbId);
    return imdbId ? { ...meta, imdbId } : meta;
  }
}
