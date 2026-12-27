import { describe, expect, it } from "vitest";
import {
  buildDisplayFolderPath,
  buildSeasonPacks,
  extractSeasonNumberFromFolderPath,
  parseChineseNumber,
  parseSeriesInfo,
  sanitizeFolderSegment,
  stripTrailingSeasonFolderSegment
} from "../src/search/series.js";
import type { ResourceCandidate } from "../src/types.js";

function makeCand(overrides: Partial<ResourceCandidate> & { index: number; id: string; title: string }): ResourceCandidate {
  return {
    url: `https://115.com/s/sw${overrides.id}?password=ab12`,
    sourceType: "pan115",
    provider: "pansou",
    sizeLabel: "4.0 GB",
    resolutionTags: ["1080p"],
    subtitleTags: ["简中"],
    similarityScore: 0.9,
    rankScore: 80,
    riskLevel: "low",
    riskReasons: [],
    requiresManualConfirmation: false,
    recommendedChannel: "115",
    ...overrides
  };
}

describe("REQ-16: TV/Anime Season Parser & Scattered Episode Pack Assembler", () => {
  it("parses Chinese and English season/episode markers while avoiding resolution/year/codec false positives", () => {
    expect(parseChineseNumber("一")).toBe(1);
    expect(parseChineseNumber("十")).toBe(10);
    expect(parseChineseNumber("十二")).toBe(12);
    expect(parseChineseNumber("二十四")).toBe(24);

    const p1 = parseSeriesInfo("三体 第一季 全24集 2160p x265 10bit HDR10 2024");
    expect(p1.seasons).toEqual([1]);
    expect(p1.isFullSeason).toBe(true);
    expect(p1.expectedTotalEpisodes).toBe(24);
    expect(p1.episodeRangesLabel).toBe("全24集");

    const p2 = parseSeriesInfo("Frieren S01E01-E12 WEB-DL 1080p DDP5.1");
    expect(p2.seasons).toEqual([1]);
    expect(p2.episodes).toHaveLength(12);
    expect(p2.episodeRangesLabel).toBe("E01-E12");
    expect(p2.isFullSeason).toBe(false);

    const p3 = parseSeriesInfo("葬送的芙莉莲 第2季 13-24话");
    expect(p3.seasons).toEqual([2]);
    expect(p3.episodes[0]).toBe(13);
    expect(p3.episodes[p3.episodes.length - 1]).toBe(24);

    const p4 = parseSeriesInfo("进击的巨人 S01-S04 全季合集 2023");
    expect(p4.isMultiSeason).toBe(true);
    expect(p4.seasons).toEqual([1, 2, 3, 4]);

    const movie = parseSeriesInfo("沙丘2 2024 2160p x265 10bit HDR10 REMUX");
    expect(movie.hasSeriesSignals).toBe(false);
    expect(movie.seasons).toEqual([]);
    expect(movie.episodes).toEqual([]);
  });

  it("uses greedy minimum set cover to deduplicate overlapping scattered links and orders ascending", () => {
    const candidates: ResourceCandidate[] = [
      makeCand({ index: 1, id: "c1", title: "三体 S01E01-E10 1080p", rankScore: 85 }),
      makeCand({ index: 2, id: "c2", title: "三体 S01E08-E16 1080p", rankScore: 82 }), // redundant overlap!
      makeCand({ index: 3, id: "c3", title: "三体 S01E11-E24 1080p", rankScore: 84 }),
      makeCand({ index: 4, id: "c4", title: "三体 S01E01-E24 播放器.exe", riskLevel: "high", rankScore: 40 })
    ];

    const packs = buildSeasonPacks({
      seriesTitle: "三体",
      mediaType: "tv",
      candidates
    });

    expect(packs).toHaveLength(1);
    const s1 = packs[0]!;
    expect(s1.packId).toBe("season-01");
    expect(s1.packMode).toBe("assembled_scattered");
    expect(s1.recommendedFolderPath).toBe("/三体/Season 01");
    expect(s1.candidateIndices).toEqual([1, 3]); // middle overlapping link c2 and high-risk c4 excluded!
    expect(s1.missingEpisodes).toEqual([]);
    expect(s1.coveredEpisodeCount).toBe(24);
    expect(s1.coverageLabel).toContain("E01-E24");
  });

  it("detects missing episodes and prioritizes complete season packs over scattered links", () => {
    const scatteredWithGap = buildSeasonPacks({
      seriesTitle: "怪奇物语",
      mediaType: "tv",
      candidates: [
        makeCand({ index: 1, id: "a", title: "怪奇物语 S01E01-E06 1080p" }),
        makeCand({ index: 2, id: "b", title: "怪奇物语 S01E08-E12 1080p" })
      ]
    });
    expect(scatteredWithGap[0]?.missingEpisodes).toEqual([7]);
    expect(scatteredWithGap[0]?.notes.join(" ")).toContain("E07");

    const withCompleteAndScattered = buildSeasonPacks({
      seriesTitle: "海贼王",
      mediaType: "anime",
      candidates: [
        makeCand({ index: 1, id: "s1a", title: "海贼王 第一季 E01-E12" }),
        makeCand({ index: 2, id: "s1full", title: "海贼王 第一季 全24集 4K", rankScore: 90 }),
        makeCand({ index: 3, id: "multi", title: "海贼王 S01-S03 全季合集" })
      ]
    });

    expect(withCompleteAndScattered.map((p) => p.packId)).toEqual(["season-01", "multi-season-1"]);
    expect(withCompleteAndScattered[0]?.packMode).toBe("complete_pack");
    expect(withCompleteAndScattered[0]?.candidateIndices).toEqual([2]);
    expect(withCompleteAndScattered[1]?.recommendedFolderPath).toBe("/海贼王");
  });

  it("uses 115 /share/snap fileNames to assemble shares whose titles lack episode numbers", () => {
    const packs = buildSeasonPacks({
      seriesTitle: "测试番剧",
      mediaType: "anime",
      candidates: [
        makeCand({
          index: 1,
          id: "f1",
          title: "测试番剧 分享合集A",
          fileNames: ["Test.S01E01.mkv", "Test.S01E02.mkv", "Test.S01E03.mkv"]
        }),
        makeCand({
          index: 2,
          id: "f2",
          title: "测试番剧 分享合集B",
          fileNames: ["Test.S01E04.mkv", "Test.S01E05.mkv", "Test.S01E06.mkv"]
        })
      ]
    });

    expect(packs).toHaveLength(1);
    expect(packs[0]?.packMode).toBe("assembled_scattered");
    expect(packs[0]?.candidateIndices).toEqual([1, 2]);
    expect(packs[0]?.coveredEpisodeCount).toBe(6);
  });

  it("returns [] for plain movies and sanitizes folder path segments safely", () => {
    const packs = buildSeasonPacks({
      seriesTitle: "沙丘2",
      mediaType: "movie",
      candidates: [makeCand({ index: 1, id: "m1", title: "沙丘2 2024 4K REMUX" })]
    });
    expect(packs).toEqual([]);

    expect(sanitizeFolderSegment('  ../Bad:Name*With?"Chars<>|\\  ')).toBe("Bad Name With Chars");
    expect(sanitizeFolderSegment("...")).toBe("Series");
  });

  it("preserves complete >20-episode season packs when /share/snap fileNames are truncated and routes '第一季 全季' to season-01", () => {
    const truncatedFiles = Array.from({ length: 20 }, (_, i) => `Frieren.S01E${String(i + 1).padStart(2, "0")}.mkv`);
    const frierenInfo = parseSeriesInfo("葬送的芙莉莲 全24集 1080p", truncatedFiles, true);
    expect(frierenInfo.isFullSeason).toBe(true);
    expect(frierenInfo.expectedTotalEpisodes).toBe(24);

    const packs = buildSeasonPacks({
      seriesTitle: "葬送的芙莉莲",
      mediaType: "anime",
      candidates: [
        makeCand({
          index: 1,
          id: "fr1",
          title: "葬送的芙莉莲 全24集 1080p",
          fileCount: 24,
          fileNames: truncatedFiles,
          fileListTruncated: true
        })
      ]
    });
    expect(packs).toHaveLength(1);
    expect(packs[0]?.packMode).toBe("complete_pack");
    expect(packs[0]?.coveredEpisodeCount).toBe(24);

    // "全集" with truncated 20 filenames must NOT cap expectedTotalEpisodes to 20
    const allEpInfo = parseSeriesInfo("某某动漫 全集", truncatedFiles, true);
    expect(allEpInfo.isFullSeason).toBe(true);
    expect(allEpInfo.expectedTotalEpisodes).toBeUndefined();

    // "第一季 全季" must map to season-01 (/三体/Season 01), NOT multi-season-1
    const singleSeasonAll = parseSeriesInfo("三体 第一季 全季 1080p");
    expect(singleSeasonAll.seasons).toEqual([1]);
    expect(singleSeasonAll.isMultiSeason).toBe(false);
    expect(singleSeasonAll.isFullSeason).toBe(true);
    const s1Packs = buildSeasonPacks({
      seriesTitle: "三体",
      mediaType: "tv",
      candidates: [makeCand({ index: 1, id: "tb1", title: "三体 第一季 全季 1080p" })]
    });
    expect(s1Packs[0]?.packId).toBe("season-01");
    expect(s1Packs[0]?.recommendedFolderPath).toBe("/三体/Season 01");
  });

  it("REQ-18: handles '更新至N集', filters incremental episodeFrom/episodeTo without flagging old eps missing, and attaches remembered folders", () => {
    const ongoing = parseSeriesInfo("三体 更新至10集 1080p");
    expect(ongoing.episodes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const remembered = new Map([
      [1, { targetCid: "777001", folderPath: "/追剧/三体/Season 01", transferredEpisodes: [1, 2] }]
    ]);

    const packs = buildSeasonPacks({
      seriesTitle: "三体",
      mediaType: "tv",
      episodeFrom: 3,
      rememberedFolders: remembered,
      candidates: [
        makeCand({ index: 1, id: "old12", title: "三体 S01E01-E02 1080p" }),
        makeCand({ index: 2, id: "new36", title: "三体 S01E03-E06 1080p" }),
        makeCand({ index: 3, id: "new810", title: "三体 S01E08-E10 1080p" })
      ]
    });

    expect(packs).toHaveLength(1);
    const p = packs[0]!;
    expect(p.candidateIndices).toEqual([2, 3]); // old E01-E02 link completely excluded!
    expect(p.missingEpisodes).toEqual([7]); // E01-E02 NOT flagged as missing!
    expect(p.existingTargetCid).toBe("777001");
    expect(p.reusingExistingFolder).toBe(true);
    expect(p.displayFolderPath).toBe("/追剧/三体/Season 01");
    expect(p.notes.join(" ")).toContain("续传至已有 115 目录");
    expect(p.notes.join(" ")).toContain("上次已存至 E02");

    // Rolling complete pack filtered by episodeFrom
    const rolling = buildSeasonPacks({
      seriesTitle: "葬送的芙莉莲",
      mediaType: "anime",
      episodeFrom: 3,
      defaultRootLabel: "/追剧",
      candidates: [makeCand({ index: 1, id: "full24", title: "葬送的芙莉莲 全24集 1080p" })]
    });
    expect(rolling[0]?.episodeFrom).toBe(3);
    expect(rolling[0]?.coverageLabel).toContain("跳过 E01-02");
    expect(rolling[0]?.displayFolderPath).toBe("/追剧/葬送的芙莉莲/Season 01");

    // Complete pack known to end before episodeFrom is excluded
    const tooShort = buildSeasonPacks({
      seriesTitle: "短剧",
      mediaType: "tv",
      episodeFrom: 5,
      candidates: [makeCand({ index: 1, id: "s2", title: "短剧 全2集 1080p" })]
    });
    expect(tooShort).toEqual([]);

    // F11: "更新至300集", "整季 E01-E02" with episodeFrom=5, buildDisplayFolderPath hygiene, and multiSeason defaultRootLabel/remembered
    const longAnime = parseSeriesInfo("海贼王 更新至300集");
    expect(longAnime.episodes).toHaveLength(300);

    const shortCompleteWithRange = buildSeasonPacks({
      seriesTitle: "短剧B",
      mediaType: "tv",
      episodeFrom: 5,
      candidates: [makeCand({ index: 1, id: "s2b", title: "短剧B 整季 E01-E02 1080p" })]
    });
    expect(shortCompleteWithRange).toEqual([]);

    expect(buildDisplayFolderPath("///三体/Season 01///", "///")).toBe("/三体/Season 01");
    expect(buildDisplayFolderPath("/三体/Season 01", "cid:12345")).toBe("/三体/Season 01");
    expect(buildDisplayFolderPath("/三体/Season 01", "/追剧")).toBe("/追剧/三体/Season 01");

    const multiRemembered = new Map([
      [0, { targetCid: "888", folderPath: "/追剧/海贼王", relativeFolderPath: "/海贼王", transferredEpisodes: [] }]
    ]);
    const multiPacks = buildSeasonPacks({
      seriesTitle: "海贼王",
      mediaType: "anime",
      rememberedFolders: multiRemembered,
      defaultRootLabel: "/追剧",
      candidates: [makeCand({ index: 1, id: "m1", title: "海贼王 S01-S03 全季合集" })]
    });
    expect(multiPacks[0]?.packId).toBe("multi-season-1");
    expect(multiPacks[0]?.existingTargetCid).toBe("888");
    expect(multiPacks[0]?.recommendedFolderPath).toBe("/海贼王");
    expect(multiPacks[0]?.displayFolderPath).toBe("/追剧/海贼王");
  });

  it("REQ-21: parses '第一季到第四季', anime notations ('第二期'/'2期'/'2nd Season'/'第3部'), and top-level share folder names in fileNames", () => {
    const multiZh = parseSeriesInfo("Re:从零开始的异世界生活 第一季到第四季");
    expect(multiZh.seasons).toEqual([1, 2, 3, 4]);
    expect(multiZh.isMultiSeason).toBe(true);

    // Real Re:Zero S4 share folder name without .mkv extension or SxxExx marker!
    const s4FromFolder = parseSeriesInfo("Re:从零开始的异世界生活", [
      "[DBD-Raws][Re: 从零开始的异世界生活 第四季][01-19TV全集+SP]"
    ]);
    expect(s4FromFolder.seasons).toEqual([4]);
    expect(s4FromFolder.isMultiSeason).toBe(false);
    expect(s4FromFolder.isFullSeason).toBe(true);
    expect(s4FromFolder.episodes).toHaveLength(19);
    expect(s4FromFolder.episodes[0]).toBe(1);
    expect(s4FromFolder.episodes[18]).toBe(19);

    expect(parseSeriesInfo("Re:从零开始的异世界生活 2nd Season").seasons).toEqual([2]);
    expect(parseSeriesInfo("Re:从零开始的异世界生活 第二期").seasons).toEqual([2]);
    expect(parseSeriesInfo("Re:从零开始的异世界生活 3期").seasons).toEqual([3]);
    // Cycle 12 (M7, L10): movie sequels ("教父 第2部") and variety shows ("奇葩说 全12期") must NOT create bogus seasons
    expect(parseSeriesInfo("教父 第2部 4K").seasons).toEqual([]);
    const variety = parseSeriesInfo("奇葩说 全12期");
    expect(variety.seasons).toEqual([]);
    expect(variety.expectedTotalEpisodes).toBe(12);

    const packs = buildSeasonPacks({
      seriesTitle: "Re：从零开始的异世界生活",
      mediaType: "anime",
      seasonFrom: 1,
      seasonTo: 4,
      candidates: [
        makeCand({ index: 1, id: "rez1", title: "Re:从零开始的异世界生活 第一季 1080p" }),
        makeCand({ index: 2, id: "rez2", title: "Re:从零开始的异世界生活 第二期 全集" }),
        makeCand({
          index: 3,
          id: "rez4",
          title: "Re:从零开始的异世界生活",
          fileNames: ["[DBD-Raws][Re: 从零开始的异世界生活 第四季][01-19TV全集+SP]"]
        })
      ]
    });
    expect(packs.map((p) => p.packId)).toEqual(["season-01", "season-02", "season-04"]);
    expect(packs.map((p) => p.recommendedFolderPath)).toEqual([
      "/Re：从零开始的异世界生活/Season 01",
      "/Re：从零开始的异世界生活/Season 02",
      "/Re：从零开始的异世界生活/Season 04"
    ]);

    expect(extractSeasonNumberFromFolderPath("/追剧/Re：从零开始的异世界生活/Season 04")).toBe(4);
    expect(extractSeasonNumberFromFolderPath("/追剧/Re：从零开始的异世界生活/第四季")).toBe(4);
    expect(extractSeasonNumberFromFolderPath("/追剧/Re：从零开始的异世界生活")).toBeUndefined();
    expect(stripTrailingSeasonFolderSegment("/Re：从零开始的异世界生活/Season 01")).toBe(
      "/Re：从零开始的异世界生活"
    );
    expect(stripTrailingSeasonFolderSegment("/Season 01")).toBe("");
    expect(extractSeasonNumberFromFolderPath("/ReZero/2nd Season")).toBe(2);
    expect(extractSeasonNumberFromFolderPath("/ReZero/2期")).toBe(2);
  });
});
