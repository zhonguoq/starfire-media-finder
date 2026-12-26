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
});
