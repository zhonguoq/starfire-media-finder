import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeLookupToken, SeriesFolderStore } from "../src/storage/series-folders.js";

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
});
