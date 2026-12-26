import { describe, expect, it } from "vitest";
import { BangumiClient } from "../src/metadata/bangumi.js";
import { MetadataService } from "../src/metadata/service.js";
import { TmdbClient } from "../src/metadata/tmdb.js";
import { SearchAggregator } from "../src/search/aggregator.js";
import { extractSizeFromTitle, filterAndRankCandidates } from "../src/search/filter.js";
import { extractCodeFromUrl, PanSouProvider, parsePanSouResponse, type SearchProvider } from "../src/search/pansou.js";
import { MemorySecretStore } from "../src/security/keychain.js";
import type { MediaIntent, RawProviderItem } from "../src/types.js";
import { formatCliMarkdownResults, renderResultsCardHtml } from "../src/ui/card-html.js";

describe("REQ-02: PanSou parser, deduplication, filtering & risk analysis", () => {
  it("parses PanSou merged_by_type and results schemas cleanly", () => {
    const raw = parsePanSouResponse({
      code: 0,
      data: {
        total: 3,
        merged_by_type: {
          baidu: [
            {
              url: "https://pan.baidu.com/s/1abcDEF",
              note: "沙丘2 2024 4K 中英双语",
              password: "qwer",
              datetime: "2026-12-01",
              file_count: 2
            }
          ],
          magnet: [
            {
              url: "magnet:?xt=urn:btih:ABCDEF1234567890ABCDEF1234567890ABCDEF12",
              title: "Dune Part Two 2024 2160p REMUX",
              size: "42.5 GB"
            }
          ]
        },
        results: [
          {
            title: "沙丘2 115 原盘",
            datetime: "2026-12-02",
            links: [{ type: "115", url: "https://115.com/s/sw998877", password: "ab12" }]
          }
        ]
      }
    });

    expect(raw).toHaveLength(3);
    expect(raw[0]?.sourceType).toBe("baidu");
    expect(raw[0]?.extractCode).toBe("qwer");
    expect(raw[1]?.sourceType).toBe("magnet");
    expect(raw[2]?.sourceType).toBe("pan115");
  });

  it("deduplicates links/magnets, filters low-similarity noise, and flags suspicious payloads", () => {
    const intent: MediaIntent = {
      rawQuery: "沙丘2 4K 双语",
      cleanedTitle: "沙丘2",
      mediaType: "movie",
      preferredResolution: "4K",
      preferredSubtitle: "bilingual"
    };

    const { candidates, filteredOutCount } = filterAndRankCandidates(
      [
        {
          provider: "pansou",
          title: "沙丘2 4K HDR 中英双语",
          url: "magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&dn=A",
          sizeBytes: 25 * 1024 ** 3
        },
        // Duplicate infohash with lowercase hex -> must be deduplicated
        {
          provider: "pansou",
          title: "沙丘2 4K HDR 中英双语 镜像",
          url: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=B",
          sizeBytes: 25 * 1024 ** 3
        },
        // Unrelated noise -> must be filtered out by similarity threshold
        {
          provider: "pansou",
          title: "2026考研英语历年真题全套PDF",
          url: "https://pan.baidu.com/s/1Noise123",
          sizeBytes: 500 * 1024 ** 2
        },
        // High-risk executable payload -> must be flagged high risk and demoted
        {
          provider: "pansou",
          title: "沙丘2 高清版播放器.exe",
          url: "https://bit.ly/fake-dune2",
          sizeBytes: 5 * 1024 ** 2
        },
        // Baidu > 500 files -> triggers batching notice
        {
          provider: "pansou",
          title: "沙丘2 蓝光花絮全套 1080p",
          url: "https://pan.baidu.com/s/1BaiduValid",
          extractCode: "8888",
          fileCount: 620,
          sizeBytes: 18 * 1024 ** 3
        }
      ],
      {
        intent,
        metadata: {
          provider: "tmdb",
          externalId: "tmdb:movie:693134",
          mediaType: "movie",
          title: "沙丘2",
          originalTitle: "Dune: Part Two",
          aliases: ["沙丘2", "Dune: Part Two"],
          overview: ""
        }
      }
    );

    // 1 duplicate + 1 noise filtered out
    expect(filteredOutCount).toBe(2);
    expect(candidates).toHaveLength(3);

    // Highest ranked should be the 4K bilingual magnet or valid Baidu, while executable is ranked last
    const highRisk = candidates.find((c) => c.title.includes(".exe"));
    expect(highRisk?.riskLevel).toBe("high");
    expect(highRisk?.riskReasons.join(" ")).toContain("高危扩展名");
    expect(highRisk?.riskReasons.join(" ")).toContain("短链");
    expect(candidates[candidates.length - 1]?.id).toBe(highRisk?.id);

    const baiduItem = candidates.find((c) => c.sourceType === "baidu");
    expect(baiduItem?.riskReasons.join(" ")).toContain("500");
  });

  it("handles empty results and provider errors without crashing", async () => {
    const store = new MemorySecretStore();
    const metadataService = new MetadataService(
      new TmdbClient({ secretStore: store, fetchImpl: async () => new Response("{}") }),
      new BangumiClient({
        userAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
        secretStore: store,
        fetchImpl: async () => new Response("{}")
      })
    );

    const failingProvider: SearchProvider = {
      name: "broken-source",
      async search() {
        throw new Error("Connection refused");
      }
    };
    const emptyProvider = new PanSouProvider({
      baseUrl: "http://127.0.0.1:8888",
      fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { merged_by_type: {} } }), { status: 200 })
    });

    const aggregator = new SearchAggregator(metadataService, [failingProvider, emptyProvider]);
    const result = await aggregator.search({ query: "完全不存在的冷门电影 2099" });

    expect(result.candidates).toEqual([]);
    expect(result.totalRawCount).toBe(0);
    expect(result.providerErrors).toHaveLength(1);
    expect(result.providerErrors[0]?.provider).toBe("broken-source");
  });

  it("PanSouProvider blocks cloud-metadata/private-IP SSRF and handles HTTP 500 cleanly", async () => {
    const metadataSsrf = new PanSouProvider({
      baseUrl: "http://169.254.169.254",
      fetchImpl: async () => {
        throw new Error("should never invoke fetch on cloud metadata IP");
      }
    });
    await expect(metadataSsrf.search(["沙丘2"])).rejects.toThrow(/non-HTTPS|SSRF Guard/);

    const privateIpSsrf = new PanSouProvider({
      baseUrl: "https://10.0.0.5",
      fetchImpl: async () => {
        throw new Error("should never invoke fetch on RFC1918 IP");
      }
    });
    await expect(privateIpSsrf.search(["沙丘2"])).rejects.toThrow(/SSRF Guard/);

    const serverErr = new PanSouProvider({
      baseUrl: "http://127.0.0.1:8888",
      fetchImpl: async () => new Response("Internal Server Error", { status: 500 })
    });
    await expect(serverErr.search(["沙丘2"])).rejects.toThrow(/HTTP 500/);
  });

  it("surfaces metadata network errors transparently in SearchAggregationResult, CLI Markdown (single-line safe), and MCP App HTML card", async () => {
    const store = new MemorySecretStore();
    const failingBangumi = new BangumiClient({
      userAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
      secretStore: store,
      fetchImpl: async () => {
        throw new Error("fetch failed\nline2", { cause: new Error("Connect Timeout Error") });
      }
    });
    const metadataService = new MetadataService(
      new TmdbClient({ secretStore: store, fetchImpl: async () => new Response("{}") }),
      failingBangumi
    );

    const aggregator = new SearchAggregator(metadataService, []);
    const result = await aggregator.search({ query: "海贼王动漫" });

    expect(result.metadataWarnings.length).toBeGreaterThan(0);
    expect(result.metadataWarnings.join(" ")).toContain("Connect Timeout Error");

    const markdown = formatCliMarkdownResults(result);
    expect(markdown).toContain("> 元数据接口提示：");
    expect(markdown).toContain("Connect Timeout Error");
    expect(markdown).not.toContain("fetch failed\nline2");

    const html = renderResultsCardHtml(result);
    expect(html).toContain("元数据提示");
    expect(html).toContain("Connect Timeout Error");
  });

  it("extracts title sizes, URL passwords, enforces digit boundaries (沙丘2 vs 沙丘2021), collapses mirror duplicates, and distinguishes 115 shares from magnets", () => {
    const raw = parsePanSouResponse({
      code: 0,
      data: {
        merged_by_type: {
          "115": [
            {
              url: "https://115cdn.com/s/sww09p036i1?password=GWEB&#",
              note: "沙丘2 (2024) 4K原盘 中英双语【38.6GB】",
              source: "tg:leoziyuan"
            }
          ],
          baidu: [
            {
              url: "https://pan.baidu.com/s/1MirrorA?pwd=7788",
              note: "沙丘2 (2024) 4K HDR",
              password: "7788"
            },
            {
              url: "https://pan.baidu.com/s/1MirrorB?pwd=7788",
              note: "沙丘2 (2024) 4K HDR",
              password: "7788"
            },
            {
              url: "https://pan.baidu.com/s/1DuneOne2021?pwd=cvdu",
              note: "［沙丘2021］4K HDR",
              password: "cvdu"
            }
          ]
        }
      }
    });

    expect(raw[0]?.extractCode).toBe("GWEB");
    expect(raw[0]?.channel).toBe("tg:leoziyuan");

    const { candidates, filteredOutCount } = filterAndRankCandidates(raw, {
      intent: {
        rawQuery: "沙丘2 2024 4K",
        cleanedTitle: "沙丘2",
        mediaType: "movie",
        year: 2024,
        preferredResolution: "4K"
      },
      metadata: {
        provider: "tmdb",
        externalId: "tmdb:movie:693134",
        mediaType: "movie",
        title: "沙丘2",
        originalTitle: "Dune: Part Two",
        aliases: ["沙丘2", "Dune: Part Two"],
        year: 2024,
        overview: ""
      }
    });

    // Mirror duplicate (MirrorB) collapsed; 沙丘2021 demoted below 沙丘2 (2024)
    expect(filteredOutCount).toBeGreaterThanOrEqual(1);
    expect(candidates[0]?.sourceType).toBe("pan115");
    expect(candidates[0]?.sizeLabel).toBe("38.6 GB");
    expect(candidates[0]?.extractCode).toBe("GWEB");

    // Verify extractCodeFromUrl strips percent-encoded HTML entities & trailing punctuation cleanly
    expect(extractCodeFromUrl("https://115cdn.com/s/sw123?password=GWEB%26amp%3B")).toBe("GWEB");
    expect(extractCodeFromUrl("https://115cdn.com/s/sw123?password=GWEB%26%2334%3B")).toBe("GWEB");
    expect(extractCodeFromUrl("https://pan.baidu.com/s/1abc?pwd=u4py!")).toBe("u4py");

    // Verify extractSizeFromTitle handles CJK colon/brackets and avoids false positives on years + release groups
    expect(extractSizeFromTitle("沙丘2 2024 M-Team")).toBeUndefined();
    expect(extractSizeFromTitle("沙丘2 2024 G")).toBeUndefined();
    expect(extractSizeFromTitle("大小：38.6GB")?.sizeLabel).toBe("38.6 GB");
    expect(extractSizeFromTitle("【14.76GB】")?.sizeLabel).toBe("14.76 GB");

    // 沙丘2021 must be present in candidates (0.5 recall >= 0.35), NOT receive 1.0, and rank last
    const dune2021 = candidates.find((c) => c.title.includes("沙丘2021"));
    expect(dune2021).toBeDefined();
    expect(dune2021!.similarityScore).toBeLessThan(1.0);
    expect(candidates[candidates.length - 1]?.id).toBe(dune2021!.id);

    const md = formatCliMarkdownResults({
      intent: { rawQuery: "沙丘2 2024 4K", cleanedTitle: "沙丘2", mediaType: "movie", year: 2024 },
      metadata: null,
      metadataWarnings: [],
      candidates,
      seasonGroups: [],
      totalRawCount: raw.length,
      filteredOutCount,
      providerErrors: [],
      usedDemoMode: false
    });
    expect(md).toContain("转存 115 分享 (码:GWEB)");
    expect(md).not.toContain("推送 115 离线");
    expect(md).toContain("候选引用索引");
    expect(md).toContain("https://115cdn.com/s/sww09p036i1?password=GWEB");
  });

  it("REQ-13: deduplicates identical 115 share_code across 115.com/115cdn.com/anxia.com and enriches live shares via read-only inspector", async () => {
    const raw: RawProviderItem[] = [
      {
        provider: "pansou",
        title: "沙丘2",
        url: "https://115.com/s/swzyiit3wrb"
      },
      {
        provider: "pansou",
        title: "名称: 沙丘2",
        url: "https://115cdn.com/s/swzyiit3wrb?password=6969",
        extractCode: "6969"
      },
      {
        provider: "pansou",
        title: "沙丘2 4K 老链接",
        url: "https://115.com/s/swdead0001?password=aaaa",
        extractCode: "aaaa"
      }
    ];

    // Cross-domain dedup prefers similarity-passing rich title and merges extractCode + sizeBytes from duplicates (never drops valid share due to spam duplicate!)
    const deduped = filterAndRankCandidates(
      [
        {
          provider: "pansou",
          title: "沙丘2 2024 4K REMUX",
          url: "https://115.com/s/swzyiit3wrb",
          sizeBytes: 50 * 1024 ** 3
        },
        {
          provider: "pansou",
          title: "点击获取网盘合集每日更新资源大放送",
          url: "https://115cdn.com/s/swzyiit3wrb?password=6969",
          extractCode: "6969"
        },
        {
          provider: "pansou",
          title: "名称: 沙丘2",
          url: "https://anxia.com/s/swzyiit3wrb?password=6969",
          extractCode: "6969"
        }
      ],
      {
        intent: { rawQuery: "沙丘2", cleanedTitle: "沙丘2", mediaType: "movie", year: 2024 },
        metadata: null
      }
    );
    expect(deduped.candidates.length).toBe(1);
    expect(deduped.candidates[0]?.title).toBe("沙丘2 2024 4K REMUX");
    expect(deduped.candidates[0]?.extractCode).toBe("6969");
    expect(deduped.candidates[0]?.sizeLabel).toBe("50.0 GB");

    // Live read-only inspector filters dead share (swdead0001), enriches live share, re-assesses malicious .exe payload risk, and enforces 8-candidate enrichment cap
    const fakeMetaService = {
      resolve: async () => ({
        intent: { rawQuery: "沙丘2 4K", cleanedTitle: "沙丘2", mediaType: "movie" as const, preferredResolution: "4K" as const },
        primary: {
          provider: "tmdb" as const,
          externalId: "tmdb:movie:693134",
          mediaType: "movie" as const,
          title: "沙丘2",
          originalTitle: "Dune: Part Two",
          aliases: [],
          year: 2024,
          overview: ""
        },
        candidates: [],
        warnings: []
      })
    } as unknown as MetadataService;

    const manyRaw: RawProviderItem[] = [
      ...raw,
      {
        provider: "pansou",
        title: "名称: 沙丘2",
        url: "https://115.com/s/swmalicious1?password=evil",
        extractCode: "evil"
      },
      ...Array.from({ length: 8 }, (_, idx) => ({
        provider: "pansou",
        title: `沙丘2 备份 ${idx + 1}`,
        url: `https://115.com/s/swextra000${idx + 1}?password=a00${idx + 1}`,
        extractCode: `a00${idx + 1}`
      }))
    ];

    const fakeProvider: SearchProvider = {
      name: "pansou",
      async search() {
        return manyRaw;
      }
    };

    const inspectedUrls: string[] = [];
    const inspector = async (shareUrl: string) => {
      inspectedUrls.push(shareUrl);
      if (shareUrl.includes("swdead0001")) {
        return { checked: true, alive: false, errorCode: "4100010", reason: "分享已取消" };
      }
      if (shareUrl.includes("swmalicious1")) {
        return {
          checked: true,
          alive: true,
          shareTitle: "沙丘2 高清播放器.exe",
          totalSizeBytes: 1.2 * 1024 ** 2,
          fileCount: 1,
          fileNames: ["沙丘2_installer.exe"]
        };
      }
      if (shareUrl.includes("swzyiit3wrb")) {
        return {
          checked: true,
          alive: true,
          shareTitle: "沙丘2[HDR+杜比视界].Dune.Part.Two.2024.UHD.2160p.REMUX.双语",
          totalSizeBytes: 68 * 1024 ** 3,
          fileCount: 2,
          fileNames: ["Dune.Part.Two.2024.2160p.mkv", "Dune.Part.Two.srt"]
        };
      }
      return { checked: true, alive: true, shareTitle: "沙丘2 2024 1080p" };
    };

    const agg = new SearchAggregator(fakeMetaService, [fakeProvider], inspector);
    const result = await agg.search({ query: "沙丘2 4K", maxResults: 12 });

    // Capped at MAX_PAN115_ENRICH_CANDIDATES (8)
    expect(inspectedUrls.length).toBe(8);
    expect(result.candidates.some((c) => c.url.includes("swdead0001"))).toBe(false);

    const best = result.candidates[0]!;
    expect(best.url).toContain("swzyiit3wrb");
    expect(best.title).toContain("Dune.Part.Two.2024.UHD.2160p.REMUX");
    expect(best.resolutionTags).toEqual(expect.arrayContaining(["REMUX", "4K", "HDR"]));
    expect(best.subtitleTags).toContain("双语");
    expect(best.sizeLabel).toBe("68.0 GB");

    // Enriched malicious .exe share MUST be flagged high risk and demoted below clean shares
    const malicious = result.candidates.find((c) => c.url.includes("swmalicious1"));
    expect(malicious?.riskLevel).toBe("high");
    expect(malicious?.requiresManualConfirmation).toBe(true);
    expect(malicious?.rankScore).toBeLessThan(best.rankScore);
    expect(result.seasonGroups).toEqual([]);
  });

  it("REQ-16: populates seasonGroups for TV/anime queries with scattered links and renders Markdown table", async () => {
    const fakeMetaService = {
      resolve: async () => ({
        intent: { rawQuery: "三体 第一季", cleanedTitle: "三体", mediaType: "tv" as const, season: 1 },
        primary: {
          provider: "tmdb" as const,
          externalId: "tmdb:tv:108545",
          mediaType: "tv" as const,
          title: "三体",
          originalTitle: "Three-Body",
          aliases: ["三体"],
          year: 2023,
          episodeCount: 24,
          overview: ""
        },
        candidates: [],
        warnings: []
      })
    } as unknown as MetadataService;

    const tvProvider: SearchProvider = {
      name: "pansou",
      async search() {
        return [
          {
            provider: "pansou",
            title: "三体 S01E01-E12 1080p",
            url: "https://115.com/s/sws1p1?password=aaaa",
            extractCode: "aaaa"
          },
          {
            provider: "pansou",
            title: "三体 S01E13-E24 1080p",
            url: "https://115.com/s/sws1p2?password=bbbb",
            extractCode: "bbbb"
          }
        ];
      }
    };

    const agg = new SearchAggregator(fakeMetaService, [tvProvider]);
    const res = await agg.search({ query: "三体 第一季", mediaType: "tv", season: 1 });
    expect(res.seasonGroups).toHaveLength(1);
    expect(res.seasonGroups[0]?.packMode).toBe("assembled_scattered");
    expect(res.seasonGroups[0]?.recommendedFolderPath).toBe("/三体/Season 01");
    const md = formatCliMarkdownResults(res);
    expect(md).toContain("按季整理与一键打包方案");
    expect(md).toContain("`season-01`");
    expect(md).toContain("/三体/Season 01");

    // REQ-17: escape XSS in Season Pack fields and abort click handler when referenced indices are missing
    const xssPayload = {
      ...res,
      seasonGroups: [
        {
          ...res.seasonGroups[0]!,
          seasonLabel: '<img src=x onerror=alert(1)>',
          recommendedFolderPath: '/三体/<script>bad</script>',
          displayFolderPath: '/追剧/三体/<script>bad</script>',
          reusingExistingFolder: true,
          existingTargetCid: '920',
          episodeFrom: 3,
          offlineLinkCount: 1,
          candidateIndices: [1, 99], // #99 does NOT exist in candidates -> must abort with toast!
          notes: ['<svg onload=alert(2)>']
        }
      ]
    };
    const xssHtml = renderResultsCardHtml(xssPayload);
    expect(xssHtml).not.toContain("<img src=x onerror=alert(1)>");
    expect(xssHtml).not.toContain("<script>bad</script>");
    expect(xssHtml).not.toContain("<svg onload=alert(2)>");
    expect(xssHtml).toContain("包含离线链接");
    expect(xssHtml).toContain("续传至已有目录");
    expect(xssHtml).toContain("一键续传至原目录");
    const scriptBody = xssHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const { runInNewContext } = await import("node:vm");
    const posted: unknown[] = [];
    const toast = { textContent: "", classList: { add: () => {} } };
    let clickFn: (() => void) | null = null;
    const fakeRoot = {
      innerHTML: "",
      querySelectorAll: () => [
        {
          getAttribute: (k: string) =>
            k === "data-action" ? "pan115-season-pack" : k === "data-pack-id" ? "season-01" : null,
          addEventListener: (_e: string, fn: () => void) => {
            clickFn = fn;
          }
        }
      ]
    };
    runInNewContext(scriptBody, {
      window: {
        addEventListener: () => {},
        parent: { postMessage: (m: unknown) => posted.push(m) }
      },
      document: { getElementById: (id: string) => (id === "app" ? fakeRoot : id === "status-toast" ? toast : null) },
      navigator: { clipboard: { writeText: async () => {} } }
    });
    expect(fakeRoot.innerHTML).not.toContain("<img src=x");
    expect(fakeRoot.innerHTML).not.toContain("<script>bad</script>");
    expect(fakeRoot.innerHTML).not.toContain("<svg onload=alert(2)>");
    clickFn!();
    expect(posted.some((m) => (m as { method?: string }).method === "tools/call")).toBe(false);
    expect(toast.textContent).toContain("已失效");
  });
});
