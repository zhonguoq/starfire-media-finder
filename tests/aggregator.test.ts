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

  it("REQ-21: preserves shorter real 115 shareTitle carrying explicit season marker during enrichment", async () => {
    const aggregator = new SearchAggregator(
      {
        resolve: async () => ({
          intent: {
            rawQuery: "Re:从零开始的异世界生活 第一季到第四季",
            cleanedTitle: "Re 从零开始的异世界生活",
            mediaType: "anime",
            seasonFrom: 1,
            seasonTo: 4
          },
          primary: {
            provider: "bangumi",
            externalId: "bgm:140001",
            mediaType: "anime",
            title: "Re：从零开始的异世界生活",
            originalTitle: "Re:ゼロから始める異世界生活",
            aliases: ["Re：从零开始的异世界生活"],
            overview: ""
          },
          warnings: []
        })
      } as unknown as MetadataService,
      [
        {
          name: "mock-rezero",
          async search() {
            return [
              {
                provider: "mock-rezero",
                title: "Re：从零开始的异世界生活 4K REMUX 中英双语 收藏版",
                url: "https://115.com/s/swrezs4?password=abcd",
                extractCode: "abcd",
                sourceType: "pan115"
              }
            ];
          }
        }
      ],
      async () => ({
        checked: true,
        alive: true,
        shareTitle: "Re:零 第四季",
        fileNames: ["[DBD-Raws][Re: 从零开始的异世界生活 第四季][01-19TV全集+SP]"]
      })
    );

    const res = await aggregator.search({ query: "Re:从零开始的异世界生活 第一季到第四季" });
    expect(res.candidates[0]?.title).toBe("Re:零 第四季");
    // M4: shorter shareTitle MUST retain resolution & subtitle tags extracted from original title
    expect(res.candidates[0]?.resolutionTags).toEqual(expect.arrayContaining(["4K", "REMUX"]));
    expect(res.candidates[0]?.subtitleTags).toEqual(expect.arrayContaining(["双语"]));
    expect(res.seasonGroups[0]?.packId).toBe("season-04");
    expect(res.seasonGroups[0]?.recommendedFolderPath).toBe("/Re：从零开始的异世界生活/Season 04");
  });

  it("REQ-22: runs bounded concurrent multi-keyword recall with dedup, error isolation, confidence tags, and CLI Markdown previews", async () => {
    const calledKeywords: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;

    const aggregator = new SearchAggregator(
      {
        resolve: async () => ({
          intent: {
            rawQuery: "ReZero S1-S4",
            cleanedTitle: "ReZero",
            mediaType: "anime"
          },
          primary: {
            provider: "bangumi",
            externalId: "bgm:140001",
            mediaType: "anime",
            title: "Re：从零开始的异世界生活",
            originalTitle: "Re:ゼロから始める異世界生活",
            aliases: ["ReZero"],
            overview: ""
          },
          warnings: []
        })
      } as unknown as MetadataService,
      [
        {
          name: "mock-multi",
          async search(kws) {
            const kw = kws[0] ?? "";
            calledKeywords.push(kw);
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 15));
            inFlight -= 1;
            if (kw.includes("第三季")) {
              throw new Error("timeout on kw");
            }
            if (kw.includes("第一季")) {
              return [
                {
                  provider: "mock-multi",
                  title: "Re：从零开始的异世界生活 第一季 1080p",
                  url: "https://115.com/s/swm1?password=aaaa",
                  extractCode: "aaaa",
                  sourceType: "pan115",
                  fileNames: ["ReZero S01 1080p"]
                }
              ];
            }
            if (kw.includes("第二季")) {
              return [
                {
                  provider: "mock-multi",
                  title: "Re：从零开始的异世界生活 圣域篇 1080p",
                  url: "https://115.com/s/swm2?password=bbbb",
                  extractCode: "bbbb",
                  sourceType: "pan115",
                  fileNames: ["[Group] ReZero 圣域篇 01-25.mkv"]
                }
              ];
            }
            if (kw.includes("OVA")) {
              return [
                {
                  provider: "mock-multi",
                  title: "Re：从零开始的异世界生活 冰结之绊 OVA",
                  url: "https://115.com/s/swmova?password=oooo",
                  extractCode: "oooo",
                  sourceType: "pan115",
                  fileNames: ["Memory Snow OVA.mkv", "Hyouketsu no Kizuna.mkv"]
                }
              ];
            }
            return [
              // Duplicate across keywords should be deduplicated
              {
                provider: "mock-multi",
                title: "Re：从零开始的异世界生活 第一季 1080p",
                url: "https://115.com/s/swm1?password=aaaa",
                extractCode: "aaaa",
                sourceType: "pan115"
              }
            ];
          }
        }
      ]
    );

    const res = await aggregator.search(
      {
        query: "ReZero 第一季到第四季",
        canonicalTitle: "Re：从零开始的异世界生活",
        aliases: ["ReZero"],
        seasonFrom: 1,
        seasonTo: 4,
        searchKeywords: [
          "ReZero 第一季",
          "ReZero 第二季",
          "ReZero 第三季",
          "ReZero 第一季", // duplicate -> deduped
          "ReZero OVA",
          "ReZero 第四季",
          "ReZero extra overflow" // capped at 5 unique keywords
        ]
      },
      {
        lookupAllRememberedFolders: () => [
          {
            seasonNumber: 1,
            folderKind: "season",
            targetCid: "1001",
            folderPath: "/追剧/ReZero/Season 01",
            transferredEpisodes: [1, 2]
          },
          {
            seasonNumber: 0,
            folderKind: "specials",
            targetCid: "1009",
            folderPath: "/追剧/ReZero/Specials",
            transferredEpisodes: []
          }
        ]
      }
    );

    // Deduped & capped at 5 unique keywords; concurrency bounded <= 4
    expect(calledKeywords.length).toBe(5);
    expect(res.searchedKeywords).toEqual([
      "ReZero 第一季",
      "ReZero 第二季",
      "ReZero 第三季",
      "ReZero OVA",
      "ReZero 第四季"
    ]);
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(4);

    // Error isolation: 第三季 failure recorded without dropping S1/S2/OVA results
    expect(res.providerErrors).toEqual([
      { provider: "mock-multi(ReZero 第三季)", message: "timeout on kw" }
    ]);
    expect(res.candidates.length).toBe(3);

    const s1 = res.candidates.find((c) => c.url.includes("swm1"));
    const arc = res.candidates.find((c) => c.url.includes("swm2"));
    const ova = res.candidates.find((c) => c.url.includes("swmova"));
    expect(s1?.seasonConfidence).toBe("explicit");
    expect(s1?.inferredSeasons).toEqual([1]);
    expect(arc?.seasonConfidence).toBe("ambiguous");
    expect(ova?.seasonConfidence).toBe("ambiguous");
    expect(ova?.inferredSeasons).toEqual([0]);

    expect(res.rememberedFolders?.length).toBe(2);

    const md = formatCliMarkdownResults(res);
    expect(md).toContain("并发检索词 (5)");
    expect(md).toContain("115 已有记忆目录");
    expect(md).toContain("Specials: `/追剧/ReZero/Specials`");
    expect(md).toContain("目录/文件:");
    expect(md).toContain("Memory Snow OVA.mkv");
    expect(md).toContain("季数置信: `ambiguous`");
  });

  it("REQ-22 (Cycle 13 regressions): escapes Markdown inline-code backticks/newlines, preserves raw query constraints with canonicalTitle, and applies 12 vs 8 enrich cap accurately", async () => {
    const inspected: string[] = [];
    const manyItems = Array.from({ length: 14 }, (_, idx) => ({
      provider: "mock-cap",
      title: `三体 第${idx + 1}条 4K`,
      url: `https://115.com/s/swcap${String(idx + 1).padStart(2, "0")}?password=abcd`,
      extractCode: "abcd",
      sourceType: "pan115" as const
    }));

    const aggregator = new SearchAggregator(
      {
        resolve: async (q: string) => ({
          intent: { rawQuery: q, cleanedTitle: q, mediaType: "tv" as const },
          primary: {
            provider: "tmdb" as const,
            externalId: "tmdb:tv:108545",
            mediaType: "tv" as const,
            title: "三体",
            originalTitle: "Three-Body",
            aliases: ["三体"],
            overview: ""
          },
          warnings: []
        })
      } as unknown as MetadataService,
      [{ name: "mock-cap", async search() { return manyItems; } }],
      async (url) => {
        inspected.push(url);
        return { checked: true, alive: true };
      }
    );

    // 1. Duplicate single keyword MUST stay at cap=8 (not trigger 12)
    inspected.length = 0;
    const dupRes = await aggregator.search({
      query: "三体 第2集之后 4K",
      canonicalTitle: "三体",
      searchKeywords: ["三体", "三体"]
    });
    expect(inspected.length).toBe(8);
    // M4: raw query constraints (episodeFrom: 3, preferredResolution: "4K") preserved even when canonicalTitle differs from query!
    expect(dupRes.intent.episodeFrom).toBe(3);
    expect(dupRes.intent.preferredResolution).toBe("4K");

    // 2. Multi-keyword (distinct > 1) raises enrich cap to 12
    inspected.length = 0;
    await aggregator.search({
      query: "三体",
      canonicalTitle: "三体",
      searchKeywords: ["三体 第一季", "三体 第二季"]
    });
    expect(inspected.length).toBe(12);

    // 3. M1: CLI Markdown neutralizes backticks & newlines in untrusted fileNames / searchedKeywords / folderPath
    const md = formatCliMarkdownResults({
      intent: { rawQuery: "test", cleanedTitle: "test", mediaType: "anime" },
      metadata: null,
      metadataWarnings: [],
      searchedKeywords: ["kw1` [evil](https://x.test) `", "kw2\nline2"],
      rememberedFolders: [
        {
          seasonNumber: 0,
          folderKind: "specials",
          targetCid: "123",
          folderPath: "/剧名/Specials` [bad](https://y.test) `",
          transferredEpisodes: []
        }
      ],
      candidates: [
        {
          id: "abc",
          index: 1,
          title: "test",
          url: "https://115.com/s/sw1",
          sourceType: "pan115",
          provider: "p",
          sizeLabel: "1 GB",
          fileNames: ["a` [fake](https://evil.example) `\nb"],
          resolutionTags: [],
          subtitleTags: [],
          similarityScore: 1,
          rankScore: 1,
          riskLevel: "low",
          riskReasons: [],
          requiresManualConfirmation: false,
          recommendedChannel: "115"
        }
      ],
      seasonGroups: [],
      totalRawCount: 1,
      filteredOutCount: 0,
      providerErrors: [],
      usedDemoMode: false
    });
    expect(md).not.toContain("` [fake]");
    expect(md).not.toContain("` [evil]");
    expect(md).not.toContain("` [bad]");
    expect(md).toContain("a' [fake](https://evil.example) ' b");
  });

  it("REQ-23: matches apostrophe titles ('Gabby's Dollhouse' vs 'Gabbys.Dollhouse'), keeps S01-S08 diversity over S14, passes cloud_types, skips non-matching providers, reports providerStats, and triggers low-hit fallback", async () => {
    const { computeTitleSimilarity } = await import("../src/search/filter.js");
    const { mapSourceFilterToPanSouCloudTypes, selectPanSouKeywords } = await import("../src/search/pansou.js");

    expect(
      computeTitleSimilarity("Gabbys.Dollhouse.S01.COMPLETE.720p.NF.WEBRip.x264-GalaxyTV", ["Gabby's Dollhouse"])
    ).toBe(1.0);
    // Digit boundary protection must stay intact
    expect(computeTitleSimilarity("［沙丘2021］4K HDR", ["沙丘2"])).toBeLessThan(1.0);

    expect(mapSourceFilterToPanSouCloudTypes(["pan115", "magnet", "ed2k"])).toEqual(["115", "magnet", "ed2k"]);
    expect(selectPanSouKeywords(["盖比的娃娃屋", "Gabbys Dollhouse", "Extra"])).toEqual([
      "盖比的娃娃屋",
      "Gabbys Dollhouse"
    ]);
    expect(selectPanSouKeywords(["沙丘2", "沙丘 2024"])).toEqual(["沙丘2"]);

    // Verify cloud_types pass-through, single-context provider called ONCE, non-matching provider skipped,
    // and multi-season round-robin ensures S01-S08 are NOT crowded out by high-seeder S14 episodes
    let singleContextCalls = 0;
    let baiduOnlyCalled = false;
    let seenCloudTypes: string[] | undefined;

    const fakeMeta = {
      resolve: async () => ({
        intent: {
          rawQuery: "盖比的娃娃屋第一到第八季",
          cleanedTitle: "盖比的娃娃屋",
          mediaType: "tv" as const,
          seasonFrom: 1,
          seasonTo: 8
        },
        primary: {
          provider: "tmdb" as const,
          externalId: "tmdb:tv:112640",
          imdbId: "tt9165438",
          mediaType: "tv" as const,
          title: "盖比的娃娃屋",
          originalTitle: "Gabby's Dollhouse",
          aliases: ["盖比的娃娃屋", "Gabby's Dollhouse"],
          overview: ""
        },
        warnings: []
      })
    } as unknown as MetadataService;

    const pansouLike: SearchProvider = {
      name: "pansou-mock",
      async search(_kws, ctx) {
        seenCloudTypes = ctx?.cloudTypes;
        return [];
      }
    };
    const baiduOnly: SearchProvider = {
      name: "baidu-only",
      producedSourceTypes: ["baidu"],
      async search() {
        baiduOnlyCalled = true;
        return [];
      }
    };
    const directMagnet: SearchProvider = {
      name: "direct-magnet",
      queryMode: "single-context",
      producedSourceTypes: ["magnet"],
      async search() {
        singleContextCalls += 1;
        const items: RawProviderItem[] = [];
        // 15 noisy high-seeder S14 episodes (out of range!)
        for (let ep = 1; ep <= 15; ep += 1) {
          items.push({
            provider: "direct-magnet",
            title: `Gabbys Dollhouse S14E${String(ep).padStart(2, "0")} 1080p`,
            url: `magnet:?xt=urn:btih:14${String(ep).padStart(38, "0")}`,
            sourceType: "magnet",
            seeders: 200
          });
        }
        // Complete packs for S01..S08 (in range!)
        for (let s = 1; s <= 8; s += 1) {
          items.push({
            provider: "direct-magnet",
            title: `Gabbys.Dollhouse.S${String(s).padStart(2, "0")}.COMPLETE.720p`,
            url: `magnet:?xt=urn:btih:00${String(s).padStart(38, "0")}`,
            sourceType: "magnet",
            seeders: 15
          });
        }
        return items;
      }
    };

    const agg = new SearchAggregator(fakeMeta, [pansouLike, baiduOnly, directMagnet]);
    const res = await agg.search({
      query: "盖比的娃娃屋第一到第八季",
      searchKeywords: ["盖比的娃娃屋", "Gabbys Dollhouse"],
      sourceFilter: ["pan115", "magnet", "ed2k"],
      maxResults: 10
    });

    expect(baiduOnlyCalled).toBe(false);
    expect(singleContextCalls).toBe(1);
    expect(seenCloudTypes).toEqual(["115", "magnet", "ed2k"]);
    expect(res.providerStats?.find((s) => s.provider === "direct-magnet")?.rawCount).toBe(23);
    // All 8 requested seasons S01..S08 must be present in top 10 despite 15 high-seeder S14 items!
    for (let s = 1; s <= 8; s += 1) {
      expect(res.candidates.some((c) => c.title.includes(`S${String(s).padStart(2, "0")}`))).toBe(true);
    }

    const md = formatCliMarkdownResults(res);
    expect(md).toContain("`tt9165438`");
    expect(md).toContain("**来源召回**");
    expect(md).toContain("direct-magnet");
    expect(md).toContain("🌱15");

    // Low-hit fallback recall retries PanSou once with forceRefresh=true
    let fallbackAttempts = 0;
    const fallbackProvider: SearchProvider = {
      name: "pansou-retry",
      async search(kws, ctx) {
        fallbackAttempts += 1;
        if (ctx?.forceRefresh) {
          return [
            {
              provider: "pansou-retry",
              title: `${kws[0]} S01 COMPLETE 1080p`,
              url: "https://115.com/s/swretry1",
              sourceType: "pan115"
            }
          ];
        }
        return [];
      }
    };
    const fallbackAgg = new SearchAggregator(fakeMeta, [fallbackProvider]);
    const fbRes = await fallbackAgg.search({ query: "盖比的娃娃屋" });
    expect(fallbackAttempts).toBe(2);
    expect(fbRes.candidates).toHaveLength(1);

    // Cycle 14 regressions:
    // 1. Full-width colon '：' matches ASCII ':' in normalizeForComparison
    expect(computeTitleSimilarity("Re:从零开始的异世界生活 第一季", ["Re：从零开始的异世界生活"])).toBe(1.0);
    // 2. riskLevel === "high" COMPLETE pack must NOT beat a clean partial candidate in round-robin diversity
    const rrRisk = filterAndRankCandidates(
      [
        {
          provider: "m",
          title: "Gabbys.Dollhouse.S01.COMPLETE.exe",
          url: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
          sourceType: "magnet",
          seeders: 50
        },
        {
          provider: "m",
          title: "Gabbys.Dollhouse.S01E01.1080p",
          url: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
          sourceType: "magnet",
          seeders: 5
        },
        {
          provider: "m",
          title: "Gabbys.Dollhouse.S02.COMPLETE.1080p",
          url: "magnet:?xt=urn:btih:3333333333333333333333333333333333333333",
          sourceType: "magnet",
          seeders: 20
        }
      ],
      {
        intent: {
          rawQuery: "Gabby S01-S02",
          cleanedTitle: "Gabby's Dollhouse",
          mediaType: "tv",
          seasonFrom: 1,
          seasonTo: 2
        },
        metadata: null,
        maxResults: 2
      }
    );
    expect(rrRisk.candidates.some((c) => c.title.includes("S01E01"))).toBe(true);
    expect(rrRisk.candidates.some((c) => c.title.includes(".exe"))).toBe(false);

    // 3. Newline control chars in c.url are stripped in CLI Markdown output
    const safeMd = formatCliMarkdownResults({
      intent: { rawQuery: "x", cleanedTitle: "x", mediaType: "movie" },
      metadata: null,
      metadataWarnings: [],
      candidates: [
        {
          id: "u1",
          index: 1,
          title: "x",
          url: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n[evil](https://phish.test)",
          sourceType: "magnet",
          provider: "m",
          sizeLabel: "1 GB",
          resolutionTags: [],
          subtitleTags: [],
          similarityScore: 1,
          rankScore: 1,
          riskLevel: "medium",
          riskReasons: [],
          requiresManualConfirmation: true,
          recommendedChannel: "115"
        }
      ],
      seasonGroups: [],
      totalRawCount: 1,
      filteredOutCount: 0,
      providerErrors: [],
      usedDemoMode: false
    });
    expect(safeMd).not.toContain("\n[evil]");
  });

  it("Issue #1 (ADR-12): renders sanitized Markdown poster images, blocks unallowlisted poster URLs, embeds bound Base64 data URIs, and handles dynamic ui/notifications/tool-result updates without stale posters", async () => {
    const validPosterUrl = "https://image.tmdb.org/t/p/w342/gabby.jpg";
    const sampleResult = {
      intent: { rawQuery: "盖比的娃娃屋", cleanedTitle: "盖比的娃娃屋", mediaType: "tv" as const },
      metadata: {
        provider: "tmdb" as const,
        externalId: "tmdb:tv:111474",
        mediaType: "tv" as const,
        title: "盖比的娃娃屋 [官方](测试)`code`\u0007\n第二行\\",
        originalTitle: "Gabby's Dollhouse",
        aliases: [],
        year: 2021,
        overview: "",
        posterUrl: validPosterUrl
      },
      metadataWarnings: [],
      candidates: [],
      seasonGroups: [],
      totalRawCount: 0,
      filteredOutCount: 0,
      providerErrors: [],
      usedDemoMode: false
    };

    const md = formatCliMarkdownResults(sampleResult);
    const imgLine = md.split("\n").find((l) => l.startsWith("![")) ?? "";
    expect(imgLine).toBe(`![盖比的娃娃屋 官方测试code 第二行](${validPosterUrl})`);
    expect(imgLine).not.toContain("[官方](测试)");
    expect(imgLine).not.toContain("\\]");
    expect(md).not.toContain("测试)`code`\u0007\n第二行");

    // Disallowed poster host is omitted from Markdown
    const blockedMd = formatCliMarkdownResults({
      ...sampleResult,
      metadata: { ...sampleResult.metadata, posterUrl: "https://evil.example/tracker.jpg" }
    });
    expect(blockedMd).not.toContain("evil.example");
    expect(blockedMd).not.toContain("![");

    // Valid Base64 data URI is embedded ONLY when bound to a validated source URL; invalid/SVG/unbound URIs are rejected
    const fakeDataUri = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgK";
    const htmlWithPoster = renderResultsCardHtml(sampleResult, { posterDataUri: fakeDataUri });
    expect(htmlWithPoster).toContain(fakeDataUri);
    expect(htmlWithPoster).toContain('id="poster-img"');

    const htmlUnbound = renderResultsCardHtml(undefined, { posterDataUri: fakeDataUri });
    expect(htmlUnbound).toContain("const EMBEDDED_POSTER_DATA_URI = null;");
    expect(htmlUnbound).toContain("const EMBEDDED_POSTER_SOURCE_URL = null;");

    const htmlRejected = renderResultsCardHtml(sampleResult, {
      posterDataUri: "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+"
    });
    expect(htmlRejected).not.toContain("image/svg+xml");
    expect(htmlRejected).toContain("const EMBEDDED_POSTER_DATA_URI = null;");

    // Behavioral VM test: initial render uses Base64, dynamic ui/notifications/tool-result switches cleanly without stale poster
    const scriptBody = htmlWithPoster.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const { runInNewContext } = await import("node:vm");
    let messageHandler: ((evt: { data: unknown }) => void) | null = null;
    const fakeRoot = { innerHTML: "", querySelectorAll: () => [] };
    runInNewContext(scriptBody, {
      window: {
        addEventListener: (ev: string, fn: (evt: { data: unknown }) => void) => {
          if (ev === "message") messageHandler = fn;
        },
        parent: { postMessage: () => {} }
      },
      document: { getElementById: (id: string) => (id === "app" ? fakeRoot : null) },
      navigator: {}
    });

    // Initial render uses preloaded Base64 data URI
    expect(fakeRoot.innerHTML).toContain(`src="${fakeDataUri}"`);

    // Dynamic update to a different allowlisted movie uses the new URL (NOT stale Base64!)
    const nextUrl = "https://lain.bgm.tv/pic/cover/c/aa/bb/999.jpg";
    messageHandler!({
      data: {
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            ...sampleResult,
            metadata: { ...sampleResult.metadata, title: "新番", posterUrl: nextUrl }
          }
        }
      }
    });
    expect(fakeRoot.innerHTML).toContain(`src="${nextUrl}"`);
    expect(fakeRoot.innerHTML).not.toContain(fakeDataUri);

    // Dynamic update with missing poster falls back to emoji
    messageHandler!({
      data: {
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            ...sampleResult,
            metadata: { ...sampleResult.metadata, title: "无海报", posterUrl: undefined }
          }
        }
      }
    });
    expect(fakeRoot.innerHTML).toContain("<span>🎬</span>");
    expect(fakeRoot.innerHTML).not.toContain("<img ");

    // Dynamic update with disallowed host falls back to emoji
    messageHandler!({
      data: {
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            ...sampleResult,
            metadata: { ...sampleResult.metadata, title: "恶意图", posterUrl: "https://evil.example/x.jpg" }
          }
        }
      }
    });
    expect(fakeRoot.innerHTML).toContain("<span>🎬</span>");
    expect(fakeRoot.innerHTML).not.toContain("evil.example");
  });
});
