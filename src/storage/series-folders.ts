import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RememberedSeriesFolder {
  externalId?: string;
  seriesTitle: string;
  aliases: string[];
  seasonNumber: number;
  baseCid: string;
  targetCid: string;
  folderPath: string;
  relativeFolderPath?: string;
  transferredEpisodes: number[];
  updatedAt: string;
}

export interface SeriesFolderLookup {
  externalId?: string;
  seriesTitle: string;
  aliases?: string[];
  seasonNumber?: number;
}

interface SeriesFoldersFileSchema {
  version: 1;
  entries: RememberedSeriesFolder[];
}

const STORE_FILENAME = "series-folders.json";
const MAX_ENTRIES = 500;
const MAX_EPISODES_PER_ENTRY = 500;

export function normalizeLookupToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

function isCanonicalExternalId(externalId?: string): boolean {
  if (!externalId) return false;
  const trimmed = externalId.trim();
  return trimmed.length > 0 && !trimmed.startsWith("query:");
}

function entryMatchesSeries(
  entry: RememberedSeriesFolder,
  lookup: Pick<SeriesFolderLookup, "externalId" | "seriesTitle" | "aliases">
): boolean {
  if (isCanonicalExternalId(lookup.externalId) && isCanonicalExternalId(entry.externalId)) {
    return entry.externalId === lookup.externalId;
  }

  const lookupTokens = new Set<string>();
  const mainLookup = normalizeLookupToken(lookup.seriesTitle);
  if (mainLookup) lookupTokens.add(mainLookup);
  for (const a of lookup.aliases ?? []) {
    const t = normalizeLookupToken(a);
    if (t) lookupTokens.add(t);
  }
  if (lookupTokens.size === 0) return false;

  const entryMain = normalizeLookupToken(entry.seriesTitle);
  if (entryMain && lookupTokens.has(entryMain)) return true;
  for (const a of entry.aliases ?? []) {
    const t = normalizeLookupToken(a);
    if (t && lookupTokens.has(t)) return true;
  }
  return false;
}

export class SeriesFolderStore {
  private readonly filePath?: string;
  private memoryEntries: RememberedSeriesFolder[] = [];

  constructor(private readonly dataDir?: string) {
    this.filePath = dataDir ? join(dataDir, STORE_FILENAME) : undefined;
    this.memoryEntries = this.loadFromDisk();
  }

  private loadFromDisk(): RememberedSeriesFolder[] {
    if (!this.filePath || !existsSync(this.filePath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<SeriesFoldersFileSchema>;
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return [];
      return raw.entries
        .filter(
          (e): e is RememberedSeriesFolder =>
            Boolean(e) &&
            typeof e === "object" &&
            typeof e.seriesTitle === "string" &&
            typeof e.targetCid === "string" &&
            /^\d+$/.test(e.targetCid) &&
            typeof e.folderPath === "string" &&
            typeof e.seasonNumber === "number" &&
            Number.isInteger(e.seasonNumber) &&
            e.seasonNumber >= 0
        )
        .map((e) => ({
          externalId: typeof e.externalId === "string" ? e.externalId : undefined,
          seriesTitle: e.seriesTitle,
          aliases: Array.isArray(e.aliases)
            ? e.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0).slice(0, 20)
            : [],
          seasonNumber: e.seasonNumber,
          baseCid: typeof e.baseCid === "string" && /^\d+$/.test(e.baseCid) ? e.baseCid : "0",
          targetCid: e.targetCid,
          folderPath: e.folderPath,
          relativeFolderPath:
            typeof e.relativeFolderPath === "string" && e.relativeFolderPath.trim().length > 0
              ? e.relativeFolderPath.trim()
              : undefined,
          transferredEpisodes: Array.isArray(e.transferredEpisodes)
            ? Array.from(
                new Set(
                  e.transferredEpisodes.filter(
                    (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 1000
                  )
                )
              )
                .sort((a, b) => a - b)
                .slice(-MAX_EPISODES_PER_ENTRY)
            : [],
          updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : new Date().toISOString()
        }));
    } catch {
      return [];
    }
  }

  private persist(entries: RememberedSeriesFolder[]): void {
    const trimmed = [...entries]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_ENTRIES);
    this.memoryEntries = trimmed;

    if (!this.filePath || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    const payload: SeriesFoldersFileSchema = { version: 1, entries: trimmed };
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  private getCurrentEntries(): RememberedSeriesFolder[] {
    if (this.filePath) {
      this.memoryEntries = this.loadFromDisk();
    }
    return this.memoryEntries;
  }

  find(lookup: SeriesFolderLookup): RememberedSeriesFolder | undefined {
    const entries = this.getCurrentEntries();
    const targetSeason = lookup.seasonNumber;
    if (targetSeason === undefined) return undefined;

    // 1. Prefer canonical externalId match first
    if (isCanonicalExternalId(lookup.externalId)) {
      const exact = entries.find(
        (e) => e.seasonNumber === targetSeason && e.externalId === lookup.externalId
      );
      if (exact) return exact;
    }

    // 2. Fallback to normalized title / alias match
    return entries.find((e) => e.seasonNumber === targetSeason && entryMatchesSeries(e, lookup));
  }

  findAllForSeries(
    lookup: Pick<SeriesFolderLookup, "externalId" | "seriesTitle" | "aliases">
  ): Map<number, RememberedSeriesFolder> {
    const entries = this.getCurrentEntries();
    const out = new Map<number, RememberedSeriesFolder>();

    // Prefer canonical externalId matches over title/alias matches
    for (const e of entries) {
      if (
        isCanonicalExternalId(lookup.externalId) &&
        e.externalId === lookup.externalId &&
        !out.has(e.seasonNumber)
      ) {
        out.set(e.seasonNumber, e);
      }
    }
    for (const e of entries) {
      if (!out.has(e.seasonNumber) && entryMatchesSeries(e, lookup)) {
        out.set(e.seasonNumber, e);
      }
    }
    return out;
  }

  remember(record: Omit<RememberedSeriesFolder, "updatedAt">): RememberedSeriesFolder {
    if (!/^\d+$/.test(record.targetCid)) {
      throw new Error(`Invalid targetCid for series folder memory: ${record.targetCid}`);
    }
    const entries = [...this.getCurrentEntries()];
    const existingIdx = entries.findIndex(
      (e) => e.seasonNumber === record.seasonNumber && entryMatchesSeries(e, record)
    );

    const cleanAliases = Array.from(
      new Set(
        [
          ...(existingIdx >= 0 ? entries[existingIdx]!.aliases : []),
          record.seriesTitle,
          ...record.aliases
        ]
          .map((a) => a.trim())
          .filter(Boolean)
      )
    ).slice(0, 20);

    const mergedEpisodes = Array.from(
      new Set([
        ...(existingIdx >= 0 ? entries[existingIdx]!.transferredEpisodes : []),
        ...record.transferredEpisodes.filter((n) => Number.isInteger(n) && n >= 1 && n <= 1000)
      ])
    )
      .sort((a, b) => a - b)
      .slice(-MAX_EPISODES_PER_ENTRY);

    const merged: RememberedSeriesFolder = {
      externalId: isCanonicalExternalId(record.externalId)
        ? record.externalId
        : existingIdx >= 0
          ? entries[existingIdx]!.externalId
          : record.externalId,
      seriesTitle: record.seriesTitle.trim(),
      aliases: cleanAliases,
      seasonNumber: record.seasonNumber,
      baseCid: /^\d+$/.test(record.baseCid) ? record.baseCid : "0",
      targetCid: record.targetCid,
      folderPath: record.folderPath.trim(),
      relativeFolderPath:
        record.relativeFolderPath?.trim() ||
        (existingIdx >= 0 ? entries[existingIdx]!.relativeFolderPath : undefined),
      transferredEpisodes: mergedEpisodes,
      updatedAt: new Date().toISOString()
    };

    if (existingIdx >= 0) {
      entries[existingIdx] = merged;
    } else {
      entries.unshift(merged);
    }

    this.persist(entries);
    return merged;
  }

  forgetTargetCid(targetCid: string): boolean {
    const entries = this.getCurrentEntries();
    const filtered = entries.filter((e) => e.targetCid !== targetCid);
    if (filtered.length === entries.length) return false;
    this.persist(filtered);
    return true;
  }
}
