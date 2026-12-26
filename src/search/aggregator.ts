import type { Pan115ShareInspectResult } from "../adapters/pan115.js";
import type { MetadataService } from "../metadata/service.js";
import type { MediaIntent, MediaMetadata, ResourceCandidate, SearchAggregationResult, SearchQueryOptions } from "../types.js";
import {
  assessCandidateRisk,
  extractResolutionTags,
  extractSizeFromTitle,
  extractSubtitleTags,
  filterAndRankCandidates,
  formatBytes
} from "./filter.js";
import type { SearchProvider } from "./pansou.js";
import { buildSeasonPacks, type RememberedFolderHint } from "./series.js";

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
const PAN115_ENRICH_CONCURRENCY = 4;

function shouldReplaceTitleWithShareTitle(currentTitle: string, shareTitle: string): boolean {
  const cur = currentTitle.trim();
  const next = shareTitle.trim();
  if (!next) return false;
  if (/^(?:名称|资源名称|片名|标题)\s*[:：]/i.test(cur)) return true;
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
    requiresMetadataConfirmation = false
  ): Promise<{ candidates: ResourceCandidate[]; deadCount: number }> {
    const toInspect = candidates
      .filter((c) => c.sourceType === "pan115")
      .slice(0, MAX_PAN115_ENRICH_CANDIDATES);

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
        updated.title = info.shareTitle;
        updated.resolutionTags = extractResolutionTags(updated.title);
        updated.subtitleTags = extractSubtitleTags(updated.title);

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
      defaultRootLabel?: string;
    }
  ): Promise<SearchAggregationResult> {
    const resolved = await this.metadataService.resolve(options.query, {
      mediaType: options.mediaType,
      year: options.year,
      season: options.season,
      includeNiche: options.allowNiche
    });

    const intent = {
      ...resolved.intent,
      preferredResolution: options.preferredResolution ?? resolved.intent.preferredResolution
    };

    const keywords = Array.from(
      new Set(
        [
          resolved.primary?.title,
          resolved.primary?.originalTitle,
          intent.cleanedTitle
        ].filter((k): k is string => Boolean(k && k.trim().length > 0))
      )
    );

    const providerErrors: Array<{ provider: string; message: string }> = [];
    const settled = await Promise.allSettled(
      this.providers.map(async (provider) => {
        try {
          return await provider.search(keywords);
        } catch (err) {
          providerErrors.push({
            provider: provider.name,
            message: (err as Error).message
          });
          return [];
        }
      })
    );

    const rawItems = settled.flatMap((res) => (res.status === "fulfilled" ? res.value : []));
    const usedDemoMode = this.providers.length > 0 && this.providers.every((p) => Boolean(p.isDemo));
    const requestedMax = options.maxResults ?? 15;
    const shouldEnrich = !usedDemoMode && (await this.canRunPan115Enrichment());

    const preLimit = shouldEnrich ? Math.min(30, requestedMax + 6) : requestedMax;

    const filtered = filterAndRankCandidates(rawItems, {
      intent,
      metadata: resolved.primary,
      sourceFilter: options.sourceFilter,
      maxResults: preLimit
    });

    let candidates = filtered.candidates;
    let filteredOutCount = filtered.filteredOutCount;

    if (shouldEnrich) {
      const enriched = await this.enrichPan115Candidates(
        candidates,
        intent.preferredResolution,
        Boolean(resolved.primary?.requiresManualConfirmation)
      );
      filteredOutCount += enriched.deadCount;
      const sliced = enriched.candidates.slice(0, requestedMax);
      filteredOutCount += Math.max(0, enriched.candidates.length - sliced.length);
      candidates = sliced.map((c, idx) => ({ ...c, index: idx + 1 }));
    }

    const rememberedFolders =
      runtimeContext?.rememberedFolders ??
      runtimeContext?.lookupRememberedFolders?.(resolved.primary, intent);

    const seasonGroups = buildSeasonPacks({
      seriesTitle: resolved.primary?.title ?? intent.cleanedTitle,
      mediaType: resolved.primary?.mediaType ?? intent.mediaType,
      requestedSeason: options.season ?? intent.season,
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
      candidates,
      seasonGroups,
      totalRawCount: rawItems.length,
      filteredOutCount,
      providerErrors,
      usedDemoMode
    };
  }
}
