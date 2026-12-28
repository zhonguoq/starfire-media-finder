import type { MediaIntent, MediaMetadata } from "../types.js";
import type { BangumiClient } from "./bangumi.js";
import { parseMediaIntent } from "./intent.js";
import type { NicheMetadataProvider } from "./niche.js";
import type { TmdbClient } from "./tmdb.js";

export interface MetadataResolutionResult {
  intent: MediaIntent;
  primary: MediaMetadata | null;
  alternatives: MediaMetadata[];
  providerUsed: "tmdb" | "bangumi" | "niche" | "fallback";
  warnings: string[];
}

export class MetadataService {
  constructor(
    private readonly tmdb: TmdbClient,
    private readonly bangumi: BangumiClient,
    private readonly niche?: NicheMetadataProvider
  ) {}

  async resolve(
    rawQuery: string,
    overrides?: Partial<Pick<MediaIntent, "mediaType" | "year" | "season" | "includeNiche">>
  ): Promise<MetadataResolutionResult> {
    const parsed = parseMediaIntent(rawQuery);
    const intent: MediaIntent = {
      ...parsed,
      mediaType: overrides?.mediaType ?? parsed.mediaType,
      year: overrides?.year ?? parsed.year,
      season: overrides?.season ?? parsed.season,
      includeNiche: overrides?.includeNiche ?? parsed.includeNiche
    };

    const warnings: string[] = [];

    if (intent.mediaType === "niche" || intent.includeNiche) {
      if (!this.niche?.enabled) {
        warnings.push(
          "Niche/adult metadata provider is disabled by default (STARFIRE_ENABLE_NICHE_PROVIDER=false). Falling back to raw query normalization; manual review required."
        );
        return {
          intent,
          primary: this.buildFallbackMetadata(intent, true),
          alternatives: [],
          providerUsed: "fallback",
          warnings
        };
      }
      try {
        const items = await this.niche.search(intent.cleanedTitle);
        if (items.length > 0) {
          return {
            intent,
            primary: items[0] ?? null,
            alternatives: items.slice(1),
            providerUsed: "niche",
            warnings
          };
        }
      } catch (err) {
        warnings.push(`Niche provider error: ${(err as Error).message}`);
      }
    }

    if (intent.mediaType === "anime") {
      try {
        const bgmResults = await this.bangumi.searchAnime(intent.cleanedTitle);
        if (bgmResults.length > 0) {
          return {
            intent,
            primary: bgmResults[0] ?? null,
            alternatives: bgmResults.slice(1),
            providerUsed: "bangumi",
            warnings
          };
        }
      } catch (err) {
        warnings.push(`Bangumi lookup failed: ${(err as Error).message}`);
      }
    }

    try {
      const tmdbResults = await this.tmdb.search(
        intent.cleanedTitle,
        intent.mediaType,
        intent.year
      );
      if (tmdbResults.length > 0) {
        const enrichedPrimary = tmdbResults[0]
          ? await this.tmdb.enrichImdbId(tmdbResults[0])
          : null;
        return {
          intent,
          primary: enrichedPrimary,
          alternatives: tmdbResults.slice(1),
          providerUsed: "tmdb",
          warnings
        };
      }
    } catch (err) {
      warnings.push(`TMDB lookup failed: ${(err as Error).message}`);
    }

    // Secondary fallback to Bangumi for unknown media type if TMDB returned nothing
    if (intent.mediaType === "unknown") {
      try {
        const bgmResults = await this.bangumi.searchAnime(intent.cleanedTitle);
        if (bgmResults.length > 0) {
          return {
            intent,
            primary: bgmResults[0] ?? null,
            alternatives: bgmResults.slice(1),
            providerUsed: "bangumi",
            warnings
          };
        }
      } catch (err) {
        warnings.push(`Bangumi fallback failed: ${(err as Error).message}`);
      }
    }

    return {
      intent,
      primary: this.buildFallbackMetadata(intent, intent.mediaType === "niche"),
      alternatives: [],
      providerUsed: "fallback",
      warnings
    };
  }

  private buildFallbackMetadata(intent: MediaIntent, requiresManualConfirmation: boolean): MediaMetadata {
    return {
      provider: "fallback",
      externalId: `query:${intent.cleanedTitle}`,
      mediaType: intent.mediaType,
      title: intent.cleanedTitle,
      originalTitle: intent.cleanedTitle,
      aliases: [intent.cleanedTitle],
      year: intent.year,
      overview: "",
      requiresManualConfirmation
    };
  }
}
