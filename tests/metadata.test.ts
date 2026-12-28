import { describe, expect, it, vi } from "vitest";
import { BangumiClient, validateBangumiUserAgent } from "../src/metadata/bangumi.js";
import { PluggableNicheProvider } from "../src/metadata/niche.js";
import { MetadataService } from "../src/metadata/service.js";
import { TmdbClient } from "../src/metadata/tmdb.js";
import { MemorySecretStore } from "../src/security/keychain.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

describe("REQ-01: Metadata clients (TMDB, Bangumi, Niche)", () => {
  it("TMDB caches search results and backs off on HTTP 429 using Retry-After", async () => {
    const store = new MemorySecretStore({ TMDB_API_KEY: "test-tmdb-key" });
    const sleepCalls: number[] = [];
    let fetchCalls = 0;

    const fetchMock = vi.fn(async (url: string) => {
      fetchCalls += 1;
      expect(url).toContain("api.themoviedb.org/3/search/movie");
      if (fetchCalls === 1) {
        return jsonResponse({ status_message: "rate limited" }, 429, { "retry-after": "1" });
      }
      return jsonResponse({
        results: [
          {
            id: 693134,
            title: "沙丘2",
            original_title: "Dune: Part Two",
            release_date: "2024-02-27",
            overview: "保罗·厄崔迪与弗雷曼人联手复仇。",
            poster_path: "/dune2.jpg",
            vote_average: 8.3
          }
        ]
      });
    });

    const tmdb = new TmdbClient({
      secretStore: store,
      fetchImpl: fetchMock,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      }
    });

    const first = await tmdb.search("沙丘2", "movie", 2024);
    expect(first).toHaveLength(1);
    expect(first[0]?.originalTitle).toBe("Dune: Part Two");
    expect(first[0]?.externalId).toBe("tmdb:movie:693134");
    expect(first[0]?.attribution).toContain("TMDB");
    expect(sleepCalls).toEqual([1000]);
    expect(fetchCalls).toBe(2);

    // Second call hits TTL cache with zero extra HTTP requests
    const second = await tmdb.search("沙丘2", "movie", 2024);
    expect(second).toEqual(first);
    expect(fetchCalls).toBe(2);
  });

  it("Bangumi v0 enforces mandatory custom User-Agent and handles 403 cleanly", async () => {
    expect(() => validateBangumiUserAgent("curl/8.4.0")).toThrow(/custom User-Agent/i);
    expect(() => validateBangumiUserAgent("Mozilla/5.0")).toThrow(/custom User-Agent/i);
    expect(() => validateBangumiUserAgent("")).toThrow(/custom User-Agent/i);

    const store = new MemorySecretStore({ BGM_PAT: "pat-secret-value" });
    const ua = "starfire-dev/starfire-media-finder/1.0.0 (https://github.com/starfire-dev/media-seacher-starfire)";

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.bgm.tv/v0/search/subjects?limit=20");
      const headers = init?.headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe(ua);
      expect(headers.Authorization).toBe("Bearer pat-secret-value");
      return jsonResponse({
        data: [
          {
            id: 400602,
            name: "葬送のフリーレン",
            name_cn: "葬送的芙莉莲",
            platform: "TV",
            date: "2023-09-29",
            eps: 28,
            rating: { score: 8.8, total: 12000, rank: 25 },
            summary: "勇者一行打倒魔王之后的故事。"
          }
        ]
      });
    });

    const bgm = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: fetchMock
    });

    const results = await bgm.searchAnime("葬送的芙莉莲");
    expect(results).toHaveLength(1);
    expect(results[0]?.externalId).toBe("bgm:400602");
    expect(results[0]?.originalTitle).toBe("葬送のフリーレン");
    expect(results[0]?.episodeCount).toBe(28);

    // Verify 403 surfaces clear error
    const bgmForbidden = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: async () => jsonResponse({ title: "Forbidden" }, 403)
    });
    await expect(bgmForbidden.searchAnime("EVA")).rejects.toThrow(/HTTP 403/i);
  });

  it("Bangumi re-ranks canonical popular TV series above minor spin-offs while preserving exact title matches", async () => {
    const store = new MemorySecretStore();
    const ua = "starfire-dev/starfire-media-finder/1.0.0 (https://github.com/starfire-dev/media-seacher-starfire)";

    const fixtureData = [
      {
        id: 311310,
        name: "海賊王女",
        name_cn: "海贼王女",
        platform: "TV",
        date: "2021-10-02",
        eps: 12,
        rating: { score: 5.2, total: 967, rank: 9838 }
      },
      {
        id: 50513,
        name: "ONE PIECE FILM Z",
        name_cn: "航海王：Z",
        platform: "剧场版",
        date: "2012-12-15",
        eps: 1,
        rating: { score: 7.3, total: 1675, rank: 1540 }
      },
      {
        id: 975,
        name: "ONE PIECE",
        name_cn: "航海王",
        platform: "TV",
        date: "1999-10-20",
        eps: 1155,
        rating: { score: 8.3, total: 15056, rank: 104 }
      }
    ];

    const bgm = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: async () => jsonResponse({ data: fixtureData })
    });

    // Alias query "海贼王" ranks canonical ONE PIECE (id=975) #1 and retains query alias
    const onePiece = await bgm.searchAnime("海贼王");
    expect(onePiece[0]?.externalId).toBe("bgm:975");
    expect(onePiece[0]?.title).toBe("航海王");
    expect(onePiece[0]?.originalTitle).toBe("ONE PIECE");
    expect(onePiece[0]?.aliases).toContain("海贼王");

    // Exact title query "海贼王女" still ranks 海贼王女 #1
    const exactMatch = await bgm.searchAnime("海贼王女");
    expect(exactMatch[0]?.externalId).toBe("bgm:311310");

    // Low-vote brand-new exact title match still decisively beats flagship 15,000-vote series
    const lowVoteBgm = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: async () =>
        jsonResponse({
          data: [
            ...fixtureData,
            {
              id: 999999,
              name: "Brand New Exact",
              name_cn: "全新冷门番",
              platform: "TV",
              rating: { score: 0, total: 2, rank: 0 }
            }
          ]
        })
    });
    const lowVoteExact = await lowVoteBgm.searchAnime("全新冷门番");
    expect(lowVoteExact[0]?.externalId).toBe("bgm:999999");

    // Explicit movie/剧场版 query boosts 剧场版 above TV series
    const movieQuery = await bgm.searchAnime("海贼王 剧场版");
    expect(movieQuery[0]?.externalId).toBe("bgm:50513");

    // Words containing "oad"/"ova" as substrings ("Cross Road", "Supernova") do NOT trigger special boost
    const nonSpecialBgm = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: async () =>
        jsonResponse({
          data: [
            { id: 1, name: "Cross Road OVA", name_cn: "Cross Road 特别篇", platform: "OVA", rating: { score: 7.0, total: 100 } },
            { id: 2, name: "Cross Road TV", name_cn: "Cross Road 正片", platform: "TV", rating: { score: 7.0, total: 100 } }
          ]
        })
    });
    const crossRoad = await nonSpecialBgm.searchAnime("Cross Road");
    expect(crossRoad[0]?.externalId).toBe("bgm:2");
  });

  it("MetadataService routes anime to Bangumi, movies to TMDB, and keeps niche disabled by default", async () => {
    const store = new MemorySecretStore({ TMDB_API_KEY: "tmdb-key" });
    const ua = "starfire-dev/starfire-media-finder/1.0.0 (https://github.com/starfire-dev/media-seacher-starfire)";

    const tmdb = new TmdbClient({
      secretStore: store,
      fetchImpl: async () =>
        jsonResponse({
          results: [{ id: 157336, title: "星际穿越", original_title: "Interstellar", release_date: "2014-11-05" }]
        })
    });

    const bgm = new BangumiClient({
      userAgent: ua,
      secretStore: store,
      fetchImpl: async () =>
        jsonResponse({
          data: [{ id: 400602, name: "葬送のフリーレン", name_cn: "葬送的芙莉莲", date: "2023-09-29" }]
        })
    });

    const disabledNiche = new PluggableNicheProvider({ enabled: false });
    const service = new MetadataService(tmdb, bgm, disabledNiche);

    const animeRes = await service.resolve("新番 葬送的芙莉莲 1080p");
    expect(animeRes.providerUsed).toBe("bangumi");
    expect(animeRes.primary?.title).toBe("葬送的芙莉莲");

    const movieRes = await service.resolve("星际穿越 2014 电影 4K");
    expect(movieRes.providerUsed).toBe("tmdb");
    expect(movieRes.primary?.originalTitle).toBe("Interstellar");

    const nicheRes = await service.resolve("ABC-1234 番号");
    expect(nicheRes.providerUsed).toBe("fallback");
    expect(nicheRes.primary?.requiresManualConfirmation).toBe(true);
    expect(nicheRes.warnings.join(" ")).toContain("disabled by default");
  });

  it("PluggableNicheProvider works when explicitly enabled over HTTPS and enforces manual confirmation", async () => {
    const enabledNiche = new PluggableNicheProvider({
      enabled: true,
      endpointUrl: "https://niche.example.org/api/search",
      fetchImpl: async (url: string) => {
        expect(url).toBe("https://niche.example.org/api/search?q=ABC-1234");
        return jsonResponse({
          items: [{ id: "abc-1234", title: "ABC-1234 Demo Entry", year: 2025 }]
        });
      }
    });

    const items = await enabledNiche.search("ABC-1234");
    expect(items).toHaveLength(1);
    expect(items[0]?.provider).toBe("niche");
    expect(items[0]?.requiresManualConfirmation).toBe(true);

    // Must still block cloud metadata SSRF even if explicitly enabled
    const ssrfNiche = new PluggableNicheProvider({
      enabled: true,
      endpointUrl: "http://169.254.169.254/latest/meta-data",
      fetchImpl: async () => {
        throw new Error("should not reach fetch");
      }
    });
    await expect(ssrfNiche.search("test")).rejects.toThrow(/non-HTTPS|SSRF Guard/);
  });

  it("REQ-23: TMDB enriches imdbId via /external_ids (TTL cached, fail-open) inside MetadataService.resolve()", async () => {
    const store = new MemorySecretStore({ TMDB_API_KEY: "tmdb-key" });
    let externalIdCalls = 0;
    const tmdb = new TmdbClient({
      secretStore: store,
      fetchImpl: async (url) => {
        if (url.includes("/search/tv")) {
          return jsonResponse({
            results: [{ id: 112640, name: "盖比的娃娃屋", original_name: "Gabby's Dollhouse", first_air_date: "2021-01-05" }]
          });
        }
        if (url.includes("/tv/112640/external_ids")) {
          externalIdCalls += 1;
          return jsonResponse({ imdb_id: "tt9165438" });
        }
        return jsonResponse({}, 404);
      }
    });
    const bgm = new BangumiClient({
      userAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://github.com/starfire-dev/media-seacher-starfire)",
      secretStore: store,
      fetchImpl: async () => jsonResponse({ data: [] })
    });

    const service = new MetadataService(tmdb, bgm);
    const first = await service.resolve("盖比的娃娃屋第一到第八季");
    expect(first.providerUsed).toBe("tmdb");
    expect(first.primary?.imdbId).toBe("tt9165438");
    expect(first.primary?.originalTitle).toBe("Gabby's Dollhouse");
    expect(first.intent.seasonFrom).toBe(1);
    expect(first.intent.seasonTo).toBe(8);
    expect(externalIdCalls).toBe(1);

    // Second call uses cached imdbId
    const second = await service.resolve("盖比的娃娃屋第一到第八季");
    expect(second.primary?.imdbId).toBe("tt9165438");
    expect(externalIdCalls).toBe(1);
  });
});
