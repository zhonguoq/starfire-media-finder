import { describe, expect, it } from "vitest";
import { parseMediaIntent } from "../src/metadata/intent.js";

describe("REQ-01: parseMediaIntent", () => {
  it("extracts Chinese movie title, year, resolution, and bilingual subtitle preferences", () => {
    const intent = parseMediaIntent("帮我找一下 沙丘2 2024 4K 中英双语字幕 电影资源");
    expect(intent.mediaType).toBe("movie");
    expect(intent.cleanedTitle).toBe("沙丘2");
    expect(intent.year).toBe(2024);
    expect(intent.preferredResolution).toBe("4K");
    expect(intent.preferredSubtitle).toBe("bilingual");
  });

  it("routes anime queries to mediaType=anime and preserves Japanese/Chinese titles", () => {
    const intent = parseMediaIntent("想看新番 葬送的芙莉莲 1080p 简中 番剧全集");
    expect(intent.mediaType).toBe("anime");
    expect(intent.cleanedTitle).toBe("葬送的芙莉莲");
    expect(intent.preferredResolution).toBe("1080p");
    expect(intent.preferredSubtitle).toBe("zh-CN");
  });

  it("extracts season and episode from S02E05 and Chinese 第2季 syntax", () => {
    const en = parseMediaIntent("Severance S02E05 2025 REMUX");
    expect(en.mediaType).toBe("tv");
    expect(en.cleanedTitle).toBe("Severance");
    expect(en.season).toBe(2);
    expect(en.episode).toBe(5);
    expect(en.preferredResolution).toBe("REMUX");

    const zh = parseMediaIntent("人生切割术 第2季 美剧 1080p");
    expect(zh.mediaType).toBe("tv");
    expect(zh.cleanedTitle).toBe("人生切割术");
    expect(zh.season).toBe(2);
  });

  it("classifies niche/code queries as mediaType=niche with includeNiche flag", () => {
    const intent = parseMediaIntent("搜一下 ABC-1234 番号资源");
    expect(intent.mediaType).toBe("niche");
    expect(intent.includeNiche).toBe(true);
  });

  it("does NOT misclassify release tags like BD-1080p, WEB-2160p, or HAL-9000 as niche", () => {
    const bd = parseMediaIntent("沙丘2 BD-1080p");
    expect(bd.mediaType).not.toBe("niche");
    expect(bd.includeNiche).toBe(false);
    expect(bd.cleanedTitle).toBe("沙丘2");
    expect(bd.preferredResolution).toBe("1080p");

    const web4k = parseMediaIntent("沙丘2 WEB-2160p");
    expect(web4k.mediaType).not.toBe("niche");
    expect(web4k.includeNiche).toBe(false);
    expect(web4k.cleanedTitle).toBe("沙丘2");
    expect(web4k.preferredResolution).toBe("4K");

    const hal = parseMediaIntent("2001太空漫游 HAL-9000 电影");
    expect(hal.mediaType).toBe("movie");
    expect(hal.includeNiche).toBe(false);
  });

  it("REQ-18: extracts incremental catch-up episode ranges ('第2集之后', '从第3集开始', '3-8集') without polluting cleanedTitle", () => {
    const afterZh = parseMediaIntent("三体 第2集之后 所有的内容");
    expect(afterZh.episodeFrom).toBe(3);
    expect(afterZh.episodeTo).toBeUndefined();
    expect(afterZh.episode).toBeUndefined();
    expect(afterZh.mediaType).toBe("tv");
    expect(afterZh.cleanedTitle).toBe("三体");

    const afterChNum = parseMediaIntent("葬送的芙莉莲 第二集以后 新集数");
    expect(afterChNum.episodeFrom).toBe(3);
    expect(afterChNum.cleanedTitle).toBe("葬送的芙莉莲");

    const fromEn = parseMediaIntent("Severance S02 E03起 1080p");
    expect(fromEn.season).toBe(2);
    expect(fromEn.episodeFrom).toBe(3);
    expect(fromEn.cleanedTitle).toBe("Severance");

    const range = parseMediaIntent("庆余年 第2季 3-8集");
    expect(range.season).toBe(2);
    expect(range.episodeFrom).toBe(3);
    expect(range.episodeTo).toBe(8);
    expect(range.cleanedTitle).toBe("庆余年");

    const fromStart = parseMediaIntent("狂飙 从第5集开始");
    expect(fromStart.episodeFrom).toBe(5);
    expect(fromStart.episodeTo).toBeUndefined();
    expect(fromStart.cleanedTitle).toBe("狂飙");

    // Combined SxxEyy incremental/range phrases & 第X集-第Y集 & 更新至N集 (F2)
    const seAfter = parseMediaIntent("Severance S02E02之后");
    expect(seAfter.season).toBe(2);
    expect(seAfter.episodeFrom).toBe(3);
    expect(seAfter.cleanedTitle).toBe("Severance");

    const seRange = parseMediaIntent("Severance S02E03-E08");
    expect(seRange.season).toBe(2);
    expect(seRange.episodeFrom).toBe(3);
    expect(seRange.episodeTo).toBe(8);
    expect(seRange.cleanedTitle).toBe("Severance");

    const seFrom = parseMediaIntent("Severance S02E03起");
    expect(seFrom.season).toBe(2);
    expect(seFrom.episodeFrom).toBe(3);
    expect(seFrom.cleanedTitle).toBe("Severance");

    const seFullRange = parseMediaIntent("Severance S02E02-S02E05");
    expect(seFullRange.season).toBe(2);
    expect(seFullRange.episodeFrom).toBe(2);
    expect(seFullRange.episodeTo).toBe(5);
    expect(seFullRange.cleanedTitle).toBe("Severance");

    const zhBothEp = parseMediaIntent("三体 第2集-第5集");
    expect(zhBothEp.episodeFrom).toBe(2);
    expect(zhBothEp.episodeTo).toBe(5);
    expect(zhBothEp.cleanedTitle).toBe("三体");

    const ongoing = parseMediaIntent("三体 更新至10集");
    expect(ongoing.mediaType).toBe("tv");
    expect(ongoing.cleanedTitle).toBe("三体");
  });

  it("REQ-21: parses multi-season ranges ('第一季到第四季', 'S01-S04', '全4季', '第二期', '2nd Season') without collapsing to season=1", () => {
    const rezero = parseMediaIntent("我想看Re:从零开始的异世界生活全部剧集 第一季到第四季");
    expect(rezero.season).toBeUndefined();
    expect(rezero.seasonFrom).toBe(1);
    expect(rezero.seasonTo).toBe(4);
    expect(rezero.mediaType).toBe("tv");
    expect(rezero.cleanedTitle).toBe("Re 从零开始的异世界生活");

    const sRange = parseMediaIntent("权力的游戏 S01-S04 4K");
    expect(sRange.season).toBeUndefined();
    expect(sRange.seasonFrom).toBe(1);
    expect(sRange.seasonTo).toBe(4);
    expect(sRange.cleanedTitle).toBe("权力的游戏");

    const allFour = parseMediaIntent("进击的巨人 全4季 1080p");
    expect(allFour.season).toBeUndefined();
    expect(allFour.seasonFrom).toBe(1);
    expect(allFour.seasonTo).toBe(4);
    expect(allFour.cleanedTitle).toBe("进击的巨人");

    const s2Ordinal = parseMediaIntent("Re:从零开始的异世界生活 2nd Season");
    expect(s2Ordinal.season).toBe(2);
    expect(s2Ordinal.mediaType).toBe("tv");

    const s2Qi = parseMediaIntent("某科学的超电磁炮 第二期");
    expect(s2Qi.season).toBe(2);
    expect(s2Qi.mediaType).toBe("tv");

    // Cycle 12 regressions (M6, M7): real titles containing "全部" & movie trilogies with "部"
    const animeTitleWithAll = parseMediaIntent("全部成为F 1080p");
    expect(animeTitleWithAll.cleanedTitle).toBe("全部成为F");
    const movieWithAll = parseMediaIntent("全部都是我的错 电影");
    expect(movieWithAll.cleanedTitle).toBe("全部都是我的错");
    const lotr = parseMediaIntent("指环王 全三部");
    expect(lotr.seasonFrom).toBeUndefined();
    expect(lotr.seasonTo).toBeUndefined();
  });
});
