import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SPECIALS_SEGMENT_RE } from "../search/series.js";
import type { SeriesFolderKind } from "../types.js";

export type { SeriesFolderKind };

export interface RememberedSeriesFolder {
  externalId?: string;
  seriesTitle: string;
  aliases: string[];
  seasonNumber: number;
  folderKind?: SeriesFolderKind;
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
  folderKind?: SeriesFolderKind;
}

const VALID_FOLDER_KINDS = new Set<SeriesFolderKind>(["season", "specials", "bundle"]);

export function inferFolderKind(
  seasonNumber: number,
  folderPath?: string,
  explicitKind?: SeriesFolderKind
): SeriesFolderKind {
  if (explicitKind && VALID_FOLDER_KINDS.has(explicitKind)) {
    return explicitKind;
  }
  if (seasonNumber >= 1) {
    return "season";
  }
  if (folderPath) {
    const segments = folderPath
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    const tail = segments[segments.length - 1];
    if (tail && SPECIALS_SEGMENT_RE.test(tail)) {
      return "specials";
    }
  }
  return "bundle";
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

export function entryMatchesSeries(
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
          folderKind: inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind),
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
    const targetKind = inferFolderKind(targetSeason, undefined, lookup.folderKind);

    const matchesTarget = (e: RememberedSeriesFolder): boolean =>
      e.seasonNumber === targetSeason &&
      inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind) === targetKind;

    // 1. Prefer canonical externalId match first
    if (isCanonicalExternalId(lookup.externalId)) {
      const exact = entries.find((e) => matchesTarget(e) && e.externalId === lookup.externalId);
      if (exact) return exact;
    }

    // 2. Fallback to normalized title / alias match
    return entries.find((e) => matchesTarget(e) && entryMatchesSeries(e, lookup));
  }

  findAllForSeries(
    lookup: Pick<SeriesFolderLookup, "externalId" | "seriesTitle" | "aliases">
  ): Map<number, RememberedSeriesFolder> {
    const entries = this.getCurrentEntries();
    const out = new Map<number, RememberedSeriesFolder>();

    const isEligible = (e: RememberedSeriesFolder): boolean =>
      inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind) !==
      "specials";

    // Prefer canonical externalId matches over title/alias matches
    for (const e of entries) {
      if (
        isEligible(e) &&
        isCanonicalExternalId(lookup.externalId) &&
        e.externalId === lookup.externalId &&
        !out.has(e.seasonNumber)
      ) {
        out.set(e.seasonNumber, e);
      }
    }
    for (const e of entries) {
      if (isEligible(e) && !out.has(e.seasonNumber) && entryMatchesSeries(e, lookup)) {
        out.set(e.seasonNumber, e);
      }
    }
    return out;
  }

  listAllForSeries(
    lookup: Pick<SeriesFolderLookup, "externalId" | "seriesTitle" | "aliases">
  ): RememberedSeriesFolder[] {
    const entries = this.getCurrentEntries();
    const byKey = new Map<string, RememberedSeriesFolder>();

    const keyOf = (e: RememberedSeriesFolder): string =>
      `${e.seasonNumber}:${inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind)}`;

    // Prefer canonical externalId matches over title/alias matches
    for (const e of entries) {
      const key = keyOf(e);
      if (
        isCanonicalExternalId(lookup.externalId) &&
        e.externalId === lookup.externalId &&
        !byKey.has(key)
      ) {
        byKey.set(key, {
          ...e,
          folderKind: inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind)
        });
      }
    }
    for (const e of entries) {
      const key = keyOf(e);
      if (!byKey.has(key) && entryMatchesSeries(e, lookup)) {
        byKey.set(key, {
          ...e,
          folderKind: inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind)
        });
      }
    }

    const kindOrder: Record<SeriesFolderKind, number> = {
      season: 0,
      specials: 1,
      bundle: 2
    };
    return Array.from(byKey.values()).sort((a, b) => {
      const ka = inferFolderKind(a.seasonNumber, a.relativeFolderPath ?? a.folderPath, a.folderKind);
      const kb = inferFolderKind(b.seasonNumber, b.relativeFolderPath ?? b.folderPath, b.folderKind);
      if (a.seasonNumber >= 1 && b.seasonNumber >= 1) return a.seasonNumber - b.seasonNumber;
      if (a.seasonNumber >= 1) return -1;
      if (b.seasonNumber >= 1) return 1;
      return kindOrder[ka] - kindOrder[kb];
    });
  }

  findByTargetCid(targetCid: string): RememberedSeriesFolder | undefined {
    const cleanCid = targetCid.trim();
    if (!cleanCid) return undefined;
    const found = this.getCurrentEntries().find((e) => e.targetCid === cleanCid);
    if (!found) return undefined;
    return {
      ...found,
      folderKind: inferFolderKind(
        found.seasonNumber,
        found.relativeFolderPath ?? found.folderPath,
        found.folderKind
      )
    };
  }

  remember(record: Omit<RememberedSeriesFolder, "updatedAt">): RememberedSeriesFolder {
    if (!/^\d+$/.test(record.targetCid)) {
      throw new Error(`Invalid targetCid for series folder memory: ${record.targetCid}`);
    }
    const targetKind = inferFolderKind(
      record.seasonNumber,
      record.relativeFolderPath ?? record.folderPath,
      record.folderKind
    );
    const entries = [...this.getCurrentEntries()];
    const existingIdx = entries.findIndex(
      (e) =>
        e.seasonNumber === record.seasonNumber &&
        inferFolderKind(e.seasonNumber, e.relativeFolderPath ?? e.folderPath, e.folderKind) ===
          targetKind &&
        entryMatchesSeries(e, record)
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
      folderKind: targetKind,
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
