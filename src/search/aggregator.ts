import type { Pan115ShareInspectResult } from "../adapters/pan115.js";
import { parseMediaIntent } from "../metadata/intent.js";
import type { MetadataService } from "../metadata/service.js";
import type {
  MediaIntent,
  MediaMetadata,
  ProviderRecallStat,
  RawProviderItem,
  RememberedFolderSummary,
  ResourceCandidate,
  SearchAggregationResult,
  SearchQueryOptions
} from "../types.js";
import {
  assessCandidateRisk,
  extractResolutionTags,
  extractSizeFromTitle,
  extractSubtitleTags,
  filterAndRankCandidates,
  formatBytes
} from "./filter.js";
import {
  mapSourceFilterToPanSouCloudTypes,
  normalizeSearchKeyword,
  type SearchProvider,
  type SearchProviderContext
} from "./pansou.js";
import {
  buildSeasonPacks,
  classifyCandidateSeasonSignal,
  parseSeriesInfo,
  type RememberedFolderHint
} from "./series.js";

export type Pan115ShareInspector = (
  shareUrl: string,
  extractCode?: string
) => Promise<Pan115ShareInspectResult>;

export interface Pan115BatchInspector {
  canInspect(): Promise<boolean>;
  inspectBatch(
    targets: ReadonlyArray<{ shareUrl: string; extractCode?: string }>
  ): Promise<Map<string, Pan115ShareInspectResult>>;
}

const MAX_PAN115_ENRICH_CANDIDATES = 8;
const MAX_PAN115_ENRICH_MULTI_SEASON_CANDIDATES = 12;
const MAX_SEARCH_KEYWORDS = 5;
const KEYWORD_RECALL_CONCURRENCY = 4;
const PAN115_ENRICH_CONCURRENCY = 4;

function shouldReplaceTitleWithShareTitle(currentTitle: string, shareTitle: string): boolean {
  const cur = currentTitle.trim();
  const next = shareTitle.trim();
  if (!next) return false;
  if (/^(?:名称|资源名称|片名|标题)\s*[:：]/i.test(cur)) return true;
  if (parseSeriesInfo(next).seasons.length > 0 && parseSeriesInfo(cur).seasons.length === 0) {
    return true;
  }
  return next.length > cur.length + 4;
}

function riskRankPenalty(level: ResourceCandidate["riskLevel"]): number {
  if (level === "high") return -40;
  if (level === "medium") return -5;
  return 0;
}

export class SearchAggregator {
  constructor(
    private readonly metadataService: MetadataService,
    private readonly providers: SearchProvider[],
    private readonly pan115Inspector?: Pan115ShareInspector | Pan115BatchInspector
  ) {}

  private async canRunPan115Enrichment(): Promise<boolean> {
    if (!this.pan115Inspector) return false;
    if (typeof this.pan115Inspector === "function") return true;
    try {
      return await this.pan115Inspector.canInspect();
    } catch {
      return false;
    }
  }

  private async runInspectMap(
    toInspect: ResourceCandidate[]
  ): Promise<Map<string, Pan115ShareInspectResult>> {
    const inspectMap = new Map<string, Pan115ShareInspectResult>();
    if (!this.pan115Inspector || toInspect.length === 0) return inspectMap;

    if (typeof this.pan115Inspector !== "function") {
      try {
        const byUrl = await this.pan115Inspector.inspectBatch(
          toInspect.map((c) => ({ shareUrl: c.url, extractCode: c.extractCode }))
        );
        for (const c of toInspect) {
          const hit = byUrl.get(c.url);
          if (hit) inspectMap.set(c.id, hit);
        }
      } catch {
        // fail-open
      }
      return inspectMap;
    }

    const singleFn = this.pan115Inspector;
    for (let i = 0; i < toInspect.length; i += PAN115_ENRICH_CONCURRENCY) {
      const batch = toInspect.slice(i, i + PAN115_ENRICH_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (c) => {
          try {
            const info = await singleFn(c.url, c.extractCode);
            return [c.id, info] as const;
          } catch {
            return [c.id, { checked: false, alive: true } satisfies Pan115ShareInspectResult] as const;
          }
        })
      );
      for (const [id, info] of results) {
        inspectMap.set(id, info);
      }
    }
    return inspectMap;
  }

  private async enrichPan115Candidates(
    candidates: ResourceCandidate[],
    preferredResolution?: string,
    requiresMetadataConfirmation = false,
    maxEnrichCandidates = MAX_PAN115_ENRICH_CANDIDATES
  ): Promise<{ candidates: ResourceCandidate[]; deadCount: number }> {
    const toInspect = candidates
      .filter((c) => c.sourceType === "pan115")
      .slice(0, maxEnrichCandidates);

    if (toInspect.length === 0) {
      return { candidates, deadCount: 0 };
    }

    const inspectMap = await this.runInspectMap(toInspect);

    let deadCount = 0;
    const enriched: ResourceCandidate[] = [];

    for (const c of candidates) {
      const info = inspectMap.get(c.id);
      if (!info || !info.checked) {
        enriched.push(c);
        continue;
      }

      if (!info.alive) {
        deadCount += 1;
        continue;
      }

      const updated: ResourceCandidate = { ...c };
      const prevRes = new Set(updated.resolutionTags);
      const prevSub = new Set(updated.subtitleTags);
      const prevRiskPenalty = riskRankPenalty(updated.riskLevel);
      let bonus = 0;

      if (info.shareTitle && shouldReplaceTitleWithShareTitle(updated.title, info.shareTitle)) {
        const isShorterSeasonOverride =
          info.shareTitle.trim().length <= updated.title.trim().length + 4 &&
          !/^(?:名称|资源名称|片名|标题)\s*[:：]/i.test(updated.title.trim());
        updated.title = info.shareTitle;
        const extractedRes = extractResolutionTags(updated.title);
        const extractedSub = extractSubtitleTags(updated.title);
        updated.resolutionTags =
          isShorterSeasonOverride && extractedRes.length === 0
            ? Array.from(prevRes)
            : isShorterSeasonOverride
              ? Array.from(new Set([...prevRes, ...extractedRes]))
              : extractedRes;
        updated.subtitleTags =
          isShorterSeasonOverride && extractedSub.length === 0
            ? Array.from(prevSub)
            : isShorterSeasonOverride
              ? Array.from(new Set([...prevSub, ...extractedSub]))
              : extractedSub;

        // Award incremental tag bonuses ONLY for newly discovered tags (never double-count!)
        if (
          preferredResolution &&
          updated.resolutionTags.includes(preferredResolution) &&
          !prevRes.has(preferredResolution)
        ) {
          bonus += 10;
        } else if (
          (updated.resolutionTags.includes("4K") && !prevRes.has("4K")) ||
          (updated.resolutionTags.includes("REMUX") && !prevRes.has("REMUX"))
        ) {
          bonus += 6;
        }
        const hadChineseSub = prevSub.has("双语") || prevSub.has("简中");
        const nowChineseSub =
          updated.subtitleTags.includes("双语") || updated.subtitleTags.includes("简中");
        if (nowChineseSub && !hadChineseSub) {
          bonus += 3;
        }
      }

      if (updated.sizeBytes === undefined) {
        if (info.totalSizeBytes && info.totalSizeBytes > 0) {
          updated.sizeBytes = info.totalSizeBytes;
          updated.sizeLabel = formatBytes(info.totalSizeBytes);
        } else {
          const fromTitle = extractSizeFromTitle(updated.title);
          if (fromTitle) {
            updated.sizeBytes = fromTitle.sizeBytes;
            updated.sizeLabel = fromTitle.sizeLabel;
          }
        }
      }

      if (info.fileCount && updated.fileCount === undefined) {
        updated.fileCount = info.fileCount;
      }

      if (info.fileNames && info.fileNames.length > 0) {
        updated.fileNames = info.fileNames.map((n) => n.trim()).filter(Boolean).slice(0, 30);
      }
      if (info.fileListTruncated !== undefined) {
        updated.fileListTruncated = info.fileListTruncated;
      }

      // Re-run security/risk assessment against newly discovered share title, size, and fileNames!
      const reassessed = assessCandidateRisk(
        {
          provider: updated.provider,
          title: updated.title,
          url: updated.url,
          extractCode: updated.extractCode,
          sourceType: updated.sourceType,
          sizeBytes: updated.sizeBytes,
          sizeLabel: updated.sizeLabel,
          fileCount: updated.fileCount,
          fileNames: info.fileNames
        },
        updated.sourceType
      );

      updated.riskLevel = reassessed.riskLevel;
      updated.riskReasons = reassessed.riskReasons;
      updated.requiresManualConfirmation =
        reassessed.requiresManualConfirmation || requiresMetadataConfirmation;

      const nextRiskPenalty = riskRankPenalty(updated.riskLevel);
      const liveBonus = updated.riskLevel === "high" ? 0 : 4;
      updated.rankScore = Number(
        (updated.rankScore + bonus + liveBonus + (nextRiskPenalty - prevRiskPenalty)).toFixed(2)
      );
      enriched.push(updated);
    }

    enriched.sort((a, b) => b.rankScore - a.rankScore);
    const reindexed = enriched.map((c, idx) => ({ ...c, index: idx + 1 }));

    return { candidates: reindexed, deadCount };
  }

  async search(
    options: SearchQueryOptions,
    runtimeContext?: {
      rememberedFolders?: ReadonlyMap<number, RememberedFolderHint>;
      lookupRememberedFolders?: (
        metadata: MediaMetadata | null,
        intent: MediaIntent
      ) => ReadonlyMap<number, RememberedFolderHint>;
      lookupAllRememberedFolders?: (
        metadata: MediaMetadata | null,
        intent: MediaIntent
      ) => RememberedFolderSummary[];
      defaultRootLabel?: string;
    }
  ): Promise<SearchAggregationResult> {
    const canonicalTrimmed = options.canonicalTitle?.trim();
    const metadataQuery = canonicalTrimmed || options.query;
    const resolved = await this.metadataService.resolve(metadataQuery, {
      mediaType: options.mediaType,
      year: options.year,
      season: options.season,
      includeNiche: options.allowNiche
    });

    // When canonicalTitle differs from raw query, preserve constraints (episodeFrom/To, seasonFrom/To, resolution, year) parsed from raw query!
    const rawQueryIntent =
      canonicalTrimmed && canonicalTrimmed !== options.query.trim()
        ? parseMediaIntent(options.query)
        : undefined;

    const intent: MediaIntent = {
      ...resolved.intent,
      rawQuery: options.query,
      mediaType:
        options.mediaType ??
        (rawQueryIntent && rawQueryIntent.mediaType !== "unknown" && resolved.intent.mediaType === "unknown"
          ? rawQueryIntent.mediaType
          : resolved.intent.mediaType),
      year: options.year ?? resolved.intent.year ?? rawQueryIntent?.year,
      season: options.season ?? resolved.intent.season ?? rawQueryIntent?.season,
      seasonFrom: options.seasonFrom ?? resolved.intent.seasonFrom ?? rawQueryIntent?.seasonFrom,
      seasonTo: options.seasonTo ?? resolved.intent.seasonTo ?? rawQueryIntent?.seasonTo,
      episode: resolved.intent.episode ?? rawQueryIntent?.episode,
      episodeFrom: options.episodeFrom ?? resolved.intent.episodeFrom ?? rawQueryIntent?.episodeFrom,
      episodeTo: options.episodeTo ?? resolved.intent.episodeTo ?? rawQueryIntent?.episodeTo,
      preferredResolution:
        options.preferredResolution ??
        resolved.intent.preferredResolution ??
        rawQueryIntent?.preferredResolution,
      preferredSubtitle: resolved.intent.preferredSubtitle ?? rawQueryIntent?.preferredSubtitle
    };

    const explicitKeywords = (options.searchKeywords ?? [])
      .map((k) => k.trim())
      .filter(Boolean);
    const recallKeywords =
      explicitKeywords.length > 0
        ? Array.from(new Set(explicitKeywords)).slice(0, MAX_SEARCH_KEYWORDS)
        : Array.from(
            new Set(
              [
                resolved.primary?.title,
                resolved.primary?.originalTitle,
                options.canonicalTitle,
                intent.cleanedTitle
              ].filter((k): k is string => Boolean(k && k.trim().length > 0))
            )
          ).slice(0, MAX_SEARCH_KEYWORDS);

    const providerErrors: Array<{ provider: string; message: string }> = [];
    const failedProviderNames = new Set<string>();
    const providerStatsMap = new Map<string, number>();
    const addProviderStat = (name: string, count: number) => {
      providerStatsMap.set(name, (providerStatsMap.get(name) ?? 0) + count);
    };
    let rawItems: RawProviderItem[] = [];

    const sourceFilterSet =
      options.sourceFilter && options.sourceFilter.length > 0
        ? new Set(options.sourceFilter)
        : null;

    const activeProviders = this.providers.filter((provider) => {
      if (!sourceFilterSet || !provider.producedSourceTypes || provider.producedSourceTypes.length === 0) {
        return true;
      }
      return provider.producedSourceTypes.some((t) => sourceFilterSet.has(t));
    });

    const providerContext: SearchProviderContext = {
      imdbId: resolved.primary?.imdbId,
      mediaType: resolved.primary?.mediaType ?? intent.mediaType,
      year: intent.year ?? resolved.primary?.year,
      season: intent.season,
      seasonFrom: intent.seasonFrom,
      seasonTo: intent.seasonTo,
      canonicalTitle: options.canonicalTitle ?? resolved.primary?.title,
      originalTitle: resolved.primary?.originalTitle,
      aliases: Array.from(
        new Set(
          [
            ...(options.aliases ?? []),
            ...(resolved.primary?.aliases ?? [])
          ].filter((s): s is string => Boolean(s && s.trim().length > 0))
        )
      ),
      cloudTypes: mapSourceFilterToPanSouCloudTypes(options.sourceFilter),
      forceRefresh: options.forceRefresh
    };

    const singleContextProviders = activeProviders.filter((p) => p.queryMode === "single-context");
    const keywordProviders = activeProviders.filter((p) => p.queryMode !== "single-context");

    const tasks: Array<{ provider: SearchProvider; keywords: string[]; label: string }> = [];
    if (explicitKeywords.length > 0) {
      for (const kw of recallKeywords) {
        for (const provider of keywordProviders) {
          tasks.push({ provider, keywords: [kw], label: `${provider.name}(${kw})` });
        }
      }
    } else {
      for (const provider of keywordProviders) {
        tasks.push({ provider, keywords: recallKeywords, label: provider.name });
      }
    }
    for (const provider of singleContextProviders) {
      tasks.push({ provider, keywords: recallKeywords, label: provider.name });
    }

    for (let i = 0; i < tasks.length; i += KEYWORD_RECALL_CONCURRENCY) {
      const batch = tasks.slice(i, i + KEYWORD_RECALL_CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map(async ({ provider, keywords, label }) => {
          try {
            const items = await provider.search(keywords, providerContext);
            addProviderStat(provider.name, items.length);
            return items;
          } catch (err) {
            addProviderStat(provider.name, 0);
            failedProviderNames.add(provider.name);
            providerErrors.push({
              provider: label,
              message: (err as Error).message
            });
            return [];
          }
        })
      );
      for (const res of settled) {
        if (res.status === "fulfilled") {
          rawItems.push(...res.value);
        }
      }
    }

    const usedDemoMode = activeProviders.length > 0 && activeProviders.every((p) => Boolean(p.isDemo));
    const defaultMaxResults =
      intent.seasonFrom !== undefined &&
      intent.seasonTo !== undefined &&
      intent.seasonTo - intent.seasonFrom >= 2
        ? Math.min(40, Math.max(20, (intent.seasonTo - intent.seasonFrom + 1) * 3))
        : 15;
    const requestedMax = options.maxResults ?? defaultMaxResults;
    const shouldEnrich = !usedDemoMode && (await this.canRunPan115Enrichment());
    const isMultiSeasonRecall =
      (explicitKeywords.length > 0 && recallKeywords.length > 1) ||
      intent.seasonFrom !== undefined ||
      intent.seasonTo !== undefined;
    const enrichCap = isMultiSeasonRecall
      ? MAX_PAN115_ENRICH_MULTI_SEASON_CANDIDATES
      : MAX_PAN115_ENRICH_CANDIDATES;

    const preLimit = shouldEnrich
      ? Math.min(50, requestedMax + (isMultiSeasonRecall ? 10 : 6))
      : requestedMax;

    const apostropheVariants = [resolved.primary?.originalTitle, options.canonicalTitle]
      .filter((s): s is string => Boolean(s && s.trim().length > 0))
      .map((s) => normalizeSearchKeyword(s));

    const extraReferenceTitles = Array.from(
      new Set(
        [options.canonicalTitle, ...(options.aliases ?? []), ...apostropheVariants]
          .map((s) => s?.trim())
          .filter((s): s is string => Boolean(s && s.length > 0))
      )
    );

    let filtered = filterAndRankCandidates(rawItems, {
      intent,
      metadata: resolved.primary,
      extraReferenceTitles,
      sourceFilter: options.sourceFilter,
      maxResults: preLimit
    });

    // Low-hit automatic fallback recall: when non-demo first pass yields < 3 candidates,
    // retry healthy keyword providers once with forceRefresh + cleaned English title (if distinct).
    const retryableKeywordProviders = keywordProviders.filter(
      (p) => !failedProviderNames.has(p.name)
    );
    if (
      !usedDemoMode &&
      !options.forceRefresh &&
      filtered.candidates.length < 3 &&
      retryableKeywordProviders.length > 0
    ) {
      const cleanedOriginal = resolved.primary?.originalTitle
        ? normalizeSearchKeyword(resolved.primary.originalTitle)
        : "";
      const fallbackKeywords = Array.from(
        new Set(
          [cleanedOriginal, recallKeywords[0]].filter((k): k is string => Boolean(k && k.length > 0))
        )
      ).slice(0, 2);

      if (fallbackKeywords.length > 0) {
        const retryContext: SearchProviderContext = {
          ...providerContext,
          forceRefresh: true
        };
        const retrySettled = await Promise.allSettled(
          retryableKeywordProviders.map(async (provider) => {
            try {
              const items = await provider.search(fallbackKeywords, retryContext);
              addProviderStat(provider.name, items.length);
              return items;
            } catch (err) {
              providerErrors.push({
                provider: `${provider.name}(retry)`,
                message: (err as Error).message
              });
              return [];
            }
          })
        );
        const retryItems = retrySettled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
        if (retryItems.length > 0) {
          rawItems = [...rawItems, ...retryItems];
          filtered = filterAndRankCandidates(rawItems, {
            intent,
            metadata: resolved.primary,
            extraReferenceTitles,
            sourceFilter: options.sourceFilter,
            maxResults: preLimit
          });
        }
      }
    }

    const providerStats: ProviderRecallStat[] = Array.from(providerStatsMap.entries()).map(
      ([provider, rawCount]) => ({ provider, rawCount })
    );

    let candidates = filtered.candidates;
    let filteredOutCount = filtered.filteredOutCount;

    if (shouldEnrich) {
      const enriched = await this.enrichPan115Candidates(
        candidates,
        intent.preferredResolution,
        Boolean(resolved.primary?.requiresManualConfirmation),
        enrichCap
      );
      filteredOutCount += enriched.deadCount;
      const sliced = enriched.candidates.slice(0, requestedMax);
      filteredOutCount += Math.max(0, enriched.candidates.length - sliced.length);
      candidates = sliced.map((c, idx) => ({ ...c, index: idx + 1 }));
    }

    // Attach inferredSeasons & seasonConfidence to every candidate after enrichment
    candidates = candidates.map((c) => {
      const info = parseSeriesInfo(
        c.title,
        c.fileNames,
        Boolean(
          c.fileListTruncated ||
            (typeof c.fileCount === "number" && c.fileNames && c.fileCount > c.fileNames.length)
        )
      );
      const signal = classifyCandidateSeasonSignal(c, info);
      return {
        ...c,
        inferredSeasons: signal.inferredSeasons,
        seasonConfidence: signal.seasonConfidence
      };
    });

    const rememberedFolders =
      runtimeContext?.rememberedFolders ??
      runtimeContext?.lookupRememberedFolders?.(resolved.primary, intent);

    const rememberedFolderSummaries: RememberedFolderSummary[] =
      runtimeContext?.lookupAllRememberedFolders?.(resolved.primary, intent) ??
      (rememberedFolders
        ? Array.from(rememberedFolders.entries()).map(([seasonNumber, hint]) => ({
            seasonNumber,
            folderKind: seasonNumber >= 1 ? "season" : "bundle",
            targetCid: hint.targetCid,
            folderPath: hint.folderPath,
            relativeFolderPath: hint.relativeFolderPath,
            transferredEpisodes: hint.transferredEpisodes
          }))
        : []);

    const seasonGroups = buildSeasonPacks({
      seriesTitle: resolved.primary?.title ?? options.canonicalTitle ?? intent.cleanedTitle,
      mediaType: resolved.primary?.mediaType ?? intent.mediaType,
      requestedSeason: options.season ?? intent.season,
      seasonFrom: intent.seasonFrom,
      seasonTo: intent.seasonTo,
      episodeFrom: options.episodeFrom ?? intent.episodeFrom,
      episodeTo: options.episodeTo ?? intent.episodeTo,
      rememberedFolders,
      defaultRootLabel: runtimeContext?.defaultRootLabel,
      candidates,
      episodeCountHint: resolved.primary?.episodeCount
    });

    return {
      intent,
      metadata: resolved.primary,
      metadataWarnings: resolved.warnings,
      searchedKeywords: recallKeywords,
      rememberedFolders: rememberedFolderSummaries.length > 0 ? rememberedFolderSummaries : undefined,
      candidates,
      seasonGroups,
      totalRawCount: rawItems.length,
      filteredOutCount,
      providerStats: providerStats.length > 0 ? providerStats : undefined,
      providerErrors,
      usedDemoMode
    };
  }
}
