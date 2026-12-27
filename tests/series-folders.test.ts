import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inferFolderKind, normalizeLookupToken, SeriesFolderStore } from "../src/storage/series-folders.js";

describe("REQ-18: Persistent SeriesFolderStore", () => {
  it("persists series+season folder mappings atomically, matches by externalId or alias, merges episodes, and forgets stale CIDs", () => {
    const dir = mkdtempSync(join(tmpdir(), "starfire-series-store-"));
    try {
      const store = new SeriesFolderStore(dir);
      store.remember({
        externalId: "tmdb:tv:108545",
        seriesTitle: "三体",
        aliases: ["Three-Body", "Three Body Problem"],
        seasonNumber: 1,
        baseCid: "900",
        targetCid: "1001",
        folderPath: "/追剧/三体/Season 01",
        transferredEpisodes: [1, 2]
      });

      // Reload fresh store from disk to verify persistence across restarts
      const reloaded = new SeriesFolderStore(dir);
      const byExtId = reloaded.find({
        externalId: "tmdb:tv:108545",
        seriesTitle: "Completely Different Name",
        seasonNumber: 1
      });
      expect(byExtId?.targetCid).toBe("1001");
      expect(byExtId?.transferredEpisodes).toEqual([1, 2]);

      const byAlias = reloaded.find({
        externalId: "query:three-body",
        seriesTitle: "three body",
        seasonNumber: 1
      });
      expect(byAlias?.targetCid).toBe("1001");
      expect(normalizeLookupToken("Three-Body!")).toBe("threebody");

      // Upserting new episodes merges sorted unique episode numbers
      reloaded.remember({
        externalId: "tmdb:tv:108545",
        seriesTitle: "三体",
        aliases: ["三体 2023"],
        seasonNumber: 1,
        baseCid: "900",
        targetCid: "1001",
        folderPath: "/追剧/三体/Season 01",
        transferredEpisodes: [2, 3, 4, 5]
      });

      const updated = reloaded.find({ externalId: "tmdb:tv:108545", seriesTitle: "三体", seasonNumber: 1 });
      expect(updated?.transferredEpisodes).toEqual([1, 2, 3, 4, 5]);
      expect(updated?.aliases).toContain("三体 2023");

      // Raw file contains zero secret fields
      const rawJson = readFileSync(join(dir, "series-folders.json"), "utf8");
      expect(rawJson).not.toMatch(/cookie|token|bduss|api_key/i);

      // Forgetting a deleted CID removes the stale mapping
      expect(reloaded.forgetTargetCid("1001")).toBe(true);
      expect(reloaded.find({ externalId: "tmdb:tv:108545", seriesTitle: "三体", seasonNumber: 1 })).toBeUndefined();
      expect(reloaded.forgetTargetCid("1001")).toBe(false);

      // F5: Different canonical externalIds sharing identical title/aliases MUST NOT collide!
      reloaded.remember({
        externalId: "tmdb:tv:100",
        seriesTitle: "三体",
        aliases: ["Three-Body"],
        seasonNumber: 1,
        baseCid: "900",
        targetCid: "2001",
        folderPath: "/追剧/三体/Season 01",
        relativeFolderPath: "/三体/Season 01",
        transferredEpisodes: [1, 2]
      });
      expect(
        reloaded.find({
          externalId: "tmdb:tv:200",
          seriesTitle: "三体",
          aliases: ["Three-Body"],
          seasonNumber: 1
        })
      ).toBeUndefined();
      reloaded.remember({
        externalId: "tmdb:tv:200",
        seriesTitle: "三体",
        aliases: ["Three-Body"],
        seasonNumber: 1,
        baseCid: "900",
        targetCid: "2002",
        folderPath: "/追剧/三体 (Netflix)/Season 01",
        relativeFolderPath: "/三体 (Netflix)/Season 01",
        transferredEpisodes: [3, 4]
      });
      expect(reloaded.find({ externalId: "tmdb:tv:100", seriesTitle: "三体", seasonNumber: 1 })?.targetCid).toBe("2001");
      expect(reloaded.find({ externalId: "tmdb:tv:100", seriesTitle: "三体", seasonNumber: 1 })?.transferredEpisodes).toEqual([1, 2]);
      expect(reloaded.find({ externalId: "tmdb:tv:200", seriesTitle: "三体", seasonNumber: 1 })?.targetCid).toBe("2002");
      expect(reloaded.find({ externalId: "tmdb:tv:200", seriesTitle: "三体", seasonNumber: 1 })?.transferredEpisodes).toEqual([3, 4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REQ-22: separates specials and bundle at seasonNumber=0, supports listAllForSeries, and infers legacy folderKind", () => {
    const dir = mkdtempSync(join(tmpdir(), "starfire-series-kind-"));
    try {
      // Seed legacy entries without folderKind
      writeFileSync(
        join(dir, "series-folders.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              externalId: "bgm:140001",
              seriesTitle: "Re：从零开始的异世界生活",
              aliases: ["ReZero"],
              seasonNumber: 1,
              baseCid: "900",
              targetCid: "3001",
              folderPath: "/追剧/ReZero/Season 01",
              relativeFolderPath: "/ReZero/Season 01",
              transferredEpisodes: [1, 2],
              updatedAt: "2026-12-27T01:00:00.000Z"
            },
            {
              externalId: "bgm:140001",
              seriesTitle: "Re：从零开始的异世界生活",
              aliases: ["ReZero"],
              seasonNumber: 0,
              baseCid: "900",
              targetCid: "3002",
              folderPath: "/追剧/ReZero/Specials",
              relativeFolderPath: "/ReZero/Specials",
              transferredEpisodes: [],
              updatedAt: "2026-12-27T01:01:00.000Z"
            },
            {
              externalId: "bgm:140001",
              seriesTitle: "Re：从零开始的异世界生活",
              aliases: ["ReZero"],
              seasonNumber: 0,
              baseCid: "900",
              targetCid: "3003",
              folderPath: "/追剧/ReZero",
              relativeFolderPath: "/ReZero",
              transferredEpisodes: [],
              updatedAt: "2026-12-27T01:02:00.000Z"
            }
          ]
        }),
        "utf8"
      );

      const store = new SeriesFolderStore(dir);
      expect(inferFolderKind(1, "/ReZero/Season 01")).toBe("season");
      expect(inferFolderKind(0, "/ReZero/Specials")).toBe("specials");
      expect(inferFolderKind(0, "/ReZero")).toBe("bundle");

      // find() matches seasonNumber + folderKind independently (no collision!)
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 1 })?.targetCid).toBe("3001");
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 0, folderKind: "specials" })?.targetCid).toBe("3002");
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 0, folderKind: "bundle" })?.targetCid).toBe("3003");
      // Omitting folderKind at seasonNumber=0 defaults to bundle (backwards compatible)
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 0 })?.targetCid).toBe("3003");

      // findAllForSeries() keeps Map<number, ...> free of specials so buildSeasonPacks never hijacks bundle slot 0
      const map = store.findAllForSeries({ externalId: "bgm:140001", seriesTitle: "ReZero" });
      expect(map.get(1)?.targetCid).toBe("3001");
      expect(map.get(0)?.targetCid).toBe("3003");

      // listAllForSeries() returns all 3 entries sorted (season -> specials -> bundle)
      const all = store.listAllForSeries({ externalId: "bgm:140001", seriesTitle: "ReZero" });
      expect(all.map((e) => `${e.seasonNumber}:${e.folderKind}:${e.targetCid}`)).toEqual([
        "1:season:3001",
        "0:specials:3002",
        "0:bundle:3003"
      ]);

      // Updating specials MUST NOT overwrite bundle!
      store.remember({
        externalId: "bgm:140001",
        seriesTitle: "Re：从零开始的异世界生活",
        aliases: ["ReZero OVA"],
        seasonNumber: 0,
        folderKind: "specials",
        baseCid: "900",
        targetCid: "3002",
        folderPath: "/追剧/ReZero/Specials",
        relativeFolderPath: "/ReZero/Specials",
        transferredEpisodes: []
      });
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 0, folderKind: "bundle" })?.targetCid).toBe("3003");
      expect(store.find({ externalId: "bgm:140001", seriesTitle: "ReZero", seasonNumber: 0, folderKind: "specials" })?.targetCid).toBe("3002");
      expect(store.findByTargetCid("3002")?.folderKind).toBe("specials");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
