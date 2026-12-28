import { describe, expect, it, vi } from "vitest";
import {
  ApiBayProvider,
  EztvProvider,
  KnabenProvider,
  MikanRssProvider,
  NyaaRssProvider
} from "../src/search/magnet-providers.js";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("REQ-23: Direct magnet & anime RSS providers", () => {
  it("ApiBayProvider prefers IMDB lookup, filters sentinel/zero-hash rows, and falls back to apostrophe-cleaned English title", async () => {
    const calledUrls: string[] = [];
    const apiBay = new ApiBayProvider({
      fetchImpl: async (url) => {
        calledUrls.push(url);
        if (url.includes("tt9165438")) {
          return jsonRes([
            {
              id: "0",
              name: "No results returned",
              info_hash: "0000000000000000000000000000000000000000"
            },
            {
              id: "84428075",
              name: "Gabbys Dollhouse S01 COMPLETE 1080p",
              info_hash: "115772189DC8BB8E549B68BB4E963B7474CCAAC8",
              seeders: "42",
              size: "3500000000",
              added: "1789370401"
            }
          ]);
        }
        return jsonRes([
          {
            id: "123",
            name: "Gabbys Dollhouse S02 COMPLETE",
            info_hash: "225772189DC8BB8E549B68BB4E963B7474CCAAC8",
            seeders: "12",
            size: "2500000000",
            added: "1789370401"
          }
        ]);
      }
    });

    expect(apiBay.queryMode).toBe("single-context");
    expect(apiBay.producedSourceTypes).toEqual(["magnet"]);

    const byImdb = await apiBay.search(["盖比的娃娃屋"], {
      imdbId: "tt9165438",
      originalTitle: "Gabby's Dollhouse"
    });
    expect(calledUrls[0]).toBe("https://apibay.org/q.php?q=tt9165438");
    expect(byImdb).toHaveLength(1);
    expect(byImdb[0]?.seeders).toBe(42);
    expect(byImdb[0]?.sizeBytes).toBe(3500000000);
    expect(byImdb[0]?.url).toContain("magnet:?xt=urn:btih:115772189dc8bb8e549b68bb4e963b7474ccaac8");

    // Empty IMDB response falls back to apostrophe-stripped English title
    const emptyFallback = new ApiBayProvider({
      fetchImpl: async (url) => {
        if (url.includes("tt9999999")) return jsonRes([{ id: "0", name: "No results", info_hash: "0".repeat(40) }]);
        expect(url).toBe("https://apibay.org/q.php?q=Gabbys%20Dollhouse");
        return jsonRes([
          {
            id: "9",
            name: "Gabbys Dollhouse S03",
            info_hash: "335772189DC8BB8E549B68BB4E963B7474CCAAC8",
            seeders: "7",
            size: "1200000000"
          }
        ]);
      }
    });
    const fallbackItems = await emptyFallback.search(["盖比的娃娃屋"], {
      imdbId: "tt9999999",
      originalTitle: "Gabby's Dollhouse"
    });
    expect(fallbackItems).toHaveLength(1);
    expect(fallbackItems[0]?.title).toContain("S03");
  });

  it("EztvProvider skips movies and performs bounded smart pagination for older requested seasons", async () => {
    const pagesFetched: number[] = [];
    const eztv = new EztvProvider({
      fetchImpl: async (url) => {
        const page = Number(new URL(url).searchParams.get("page"));
        pagesFetched.push(page);
        if (page === 1) {
          return jsonRes({
            torrents_count: 250,
            torrents: Array.from({ length: 100 }, (_, i) => ({
              title: `Gabbys Dollhouse S12E${String(i + 1).padStart(2, "0")} 1080p`,
              hash: `a${String(i).padStart(39, "0")}`,
              season: "12",
              seeds: 5,
              size_bytes: "100000000",
              date_released_unix: 1789370401
            }))
          });
        }
        return jsonRes({
          torrents_count: 250,
          torrents: [
            {
              title: "Gabbys Dollhouse S01E01 1080p",
              hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              season: "1",
              seeds: 15,
              size_bytes: "200000000",
              date_released_unix: 1700000000
            },
            {
              title: "Bad non-magnet",
              magnet_url: "http://evil.example/file.torrent",
              hash: "invalid-hash",
              season: "1"
            }
          ]
        });
      }
    });

    // Skip movies
    expect(await eztv.search(["Dune"], { imdbId: "tt15239678", mediaType: "movie" })).toEqual([]);
    expect(pagesFetched).toEqual([]);

    // Fetch page 2 automatically when seasonFrom=1 < minSeasonSeen=12
    const items = await eztv.search(["盖比的娃娃屋"], {
      imdbId: "tt9165438",
      mediaType: "tv",
      seasonFrom: 1,
      seasonTo: 8
    });
    expect(pagesFetched).toEqual([1, 2]);
    expect(items.some((i) => i.title.includes("S01E01"))).toBe(true);
    expect(items.some((i) => i.title === "Bad non-magnet")).toBe(false);
  });

  it("KnabenProvider posts safe multi-season queries, validates hashes/magnets, and preserves liveSeeders", async () => {
    const queries: string[] = [];
    const knaben = new KnabenProvider({
      fetchImpl: vi.fn(async (url, init) => {
        expect(url).toBe("https://api.knaben.org/v1");
        const parsed = JSON.parse(String(init?.body)) as { query: string; hide_unsafe: boolean; hide_xxx: boolean };
        expect(parsed.hide_unsafe).toBe(true);
        expect(parsed.hide_xxx).toBe(true);
        queries.push(parsed.query);
        return jsonRes({
          hits: [
            {
              title: "Gabbys.Dollhouse.S01.COMPLETE.720p.NF.WEBRip.x264-GalaxyTV",
              hash: "157E5BEFB5195460685CF0FE35CCE8EEBA180923",
              magnetUrl: "magnet:?xt=urn:btih:157E5BEFB5195460685CF0FE35CCE8EEBA180923&dn=Gabby",
              bytes: 1642824990,
              seeders: 29,
              liveSeeders: 27,
              date: "2022-07-12T23:00:00+00:00",
              tracker: "The Pirate Bay"
            },
            {
              title: "Hash-only fallback",
              hash: "cccccccccccccccccccccccccccccccccccccccc",
              magnetUrl: null,
              bytes: 500000000,
              seeders: 10
            }
          ]
        });
      })
    });

    const items = await knaben.search(["盖比的娃娃屋"], {
      originalTitle: "Gabby's Dollhouse",
      seasonFrom: 1,
      seasonTo: 8
    });
    expect(queries.length).toBeLessThanOrEqual(4);
    expect(queries).toContain("Gabbys Dollhouse");
    expect(queries).toContain("Gabbys Dollhouse COMPLETE");
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items[0]?.seeders).toBe(27);
    expect(items[1]?.url).toContain("magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc");
  });

  it("NyaaRssProvider and MikanRssProvider parse RSS XML safely with entity decoding, size parsing, and 2 MB cap", async () => {
    const nyaaXml = `<?xml version="1.0"?><rss><channel><item>
      <title><![CDATA[[Sub] Re:Zero &amp; Friends S4 [1080p]]]></title>
      <nyaa:infoHash>d22ea037edf5c2e7b778d2166d98b321a8c3d2ff</nyaa:infoHash>
      <nyaa:seeders>13</nyaa:seeders>
      <nyaa:size>11.4 GiB</nyaa:size>
      <pubDate>Tue, 22 Dec 2026 04:28:41 -0000</pubDate>
    </item></channel></rss>`;

    const nyaa = new NyaaRssProvider({
      fetchImpl: async (url) => {
        expect(url).toContain("https://nyaa.si/?page=rss");
        return new Response(nyaaXml, { status: 200 });
      }
    });
    // Skips pure English non-anime TV
    expect(await nyaa.search(["Gabby's Dollhouse"], { mediaType: "tv", originalTitle: "Gabby's Dollhouse" })).toEqual([]);
    const nyaaItems = await nyaa.search(["Re:从零开始的异世界生活"], {
      mediaType: "anime",
      originalTitle: "Re:Zero"
    });
    expect(nyaaItems).toHaveLength(1);
    expect(nyaaItems[0]?.title).toBe("[Sub] Re:Zero &amp; Friends S4 [1080p]".replace("&amp;", "&"));
    expect(nyaaItems[0]?.seeders).toBe(13);
    expect(nyaaItems[0]?.sizeBytes).toBe(Math.round(11.4 * 1024 ** 3));

    const mikanXml = `<rss><channel><item>
      <title>【TSDM字幕组】[Re:从零开始的异世界生活 第4季][19]</title>
      <link>https://mikanani.me/Home/Episode/f62cf1902e97d021fa111a9d70f93495244a2d3a</link>
      <torrent><contentLength>544315776</contentLength><pubDate>2026-12-21T10:16:00</pubDate></torrent>
      <enclosure length="544315776" url="https://mikanani.me/Download/20261221/f62cf1902e97d021fa111a9d70f93495244a2d3a.torrent" />
    </item></channel></rss>`;

    const mikan = new MikanRssProvider({
      fetchImpl: async (url) => {
        expect(url).toContain("https://mikanani.me/RSS/Search");
        return new Response(mikanXml, { status: 200 });
      }
    });
    const mikanItems = await mikan.search(["Re:从零开始的异世界生活"], { mediaType: "anime" });
    expect(mikanItems).toHaveLength(1);
    expect(mikanItems[0]?.url).toContain("magnet:?xt=urn:btih:f62cf1902e97d021fa111a9d70f93495244a2d3a");
    expect(mikanItems[0]?.sizeBytes).toBe(544315776);

    // Reject oversized >2 MB response
    const oversized = new MikanRssProvider({
      fetchImpl: async () =>
        new Response("x".repeat(10), {
          status: 200,
          headers: { "content-length": String(3 * 1024 * 1024) }
        })
    });
    await expect(oversized.search(["海贼王"], { mediaType: "anime" })).rejects.toThrow(/exceeds/);
  });

  it("Cycle 14 regressions: blocks 3xx redirects, rejects >40-char BTIH & newline magnets, handles EZTV string torrents_count & season=0 page1, and fixes Nyaa/Mikan anime gating", async () => {
    // 1. All providers pass redirect: "error" and reject raw 302 responses
    let seenRedirect: RequestRedirect | undefined;
    const redirectApiBay = new ApiBayProvider({
      fetchImpl: async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" }
        });
      }
    });
    await expect(redirectApiBay.search(["test"])).rejects.toThrow(/redirect/i);
    expect(seenRedirect).toBe("error");

    // 2. Reject >40-char BTIH and newline-injected magnetUrl in KnabenProvider
    const knabenEvil = new KnabenProvider({
      fetchImpl: async () =>
        jsonRes({
          hits: [
            {
              title: "Overlong hash",
              magnetUrl: `magnet:?xt=urn:btih:${"a".repeat(45)}&dn=bad`,
              bytes: 1000,
              seeders: 10
            },
            {
              title: "Newline injection",
              magnetUrl: `magnet:?xt=urn:btih:${"b".repeat(40)}&dn=x\n\n[Click](https://phish.example)`,
              bytes: 1000,
              seeders: 10
            },
            {
              title: "Valid magnet",
              magnetUrl: `magnet:?xt=urn:btih:${"c".repeat(40)}&dn=ok`,
              bytes: 1000,
              seeders: 10
            }
          ]
        })
    });
    const knabenFiltered = await knabenEvil.search(["valid"], { originalTitle: "valid" });
    expect(knabenFiltered).toHaveLength(1);
    expect(knabenFiltered[0]?.title).toBe("Valid magnet");

    // 3. EZTV string torrents_count & season="0"-only page 1 still paginates to page 2
    const eztvPages: number[] = [];
    const eztv = new EztvProvider({
      fetchImpl: async (url) => {
        const page = Number(new URL(url).searchParams.get("page"));
        eztvPages.push(page);
        if (page === 1) {
          return jsonRes({
            torrents_count: "150",
            torrents: Array.from({ length: 100 }, (_, i) => ({
              title: `Special ${i + 1}`,
              hash: `d${String(i).padStart(39, "0")}`,
              season: "0",
              seeds: 1,
              size_bytes: "100000"
            }))
          });
        }
        return jsonRes({
          torrents_count: "150",
          torrents: [
            {
              title: "Show S01E01 1080p",
              hash: "e".repeat(40),
              season: "1",
              seeds: 5,
              size_bytes: "200000"
            }
          ]
        });
      }
    });
    const eztvRes = await eztv.search(["Show"], { imdbId: "tt1234567", mediaType: "tv", seasonFrom: 1 });
    expect(eztvPages).toEqual([1, 2]);
    expect(eztvRes.some((i) => i.title.includes("S01E01"))).toBe(true);

    // 4. Nyaa skips Chinese-queried Western TV/movie; Mikan allows Kanji-only Japanese anime & skips Western TV even with "第一季"
    let nyaaCalled = false;
    const nyaaGating = new NyaaRssProvider({
      fetchImpl: async () => {
        nyaaCalled = true;
        return new Response("<rss><channel></channel></rss>", { status: 200 });
      }
    });
    expect(
      await nyaaGating.search(["盖比的娃娃屋"], {
        mediaType: "tv",
        canonicalTitle: "盖比的娃娃屋",
        originalTitle: "Gabby's Dollhouse"
      })
    ).toEqual([]);
    expect(
      await nyaaGating.search(["星际穿越"], {
        mediaType: "movie",
        canonicalTitle: "星际穿越",
        originalTitle: "Interstellar"
      })
    ).toEqual([]);
    expect(nyaaCalled).toBe(false);

    const mikanQueries: string[] = [];
    const mikanGating = new MikanRssProvider({
      fetchImpl: async (url) => {
        mikanQueries.push(url);
        return new Response("<rss><channel></channel></rss>", { status: 200 });
      }
    });
    // Western TV with "第一季" must NOT hit Mikan
    expect(
      await mikanGating.search(["盖比的娃娃屋 第一季"], {
        mediaType: "tv",
        canonicalTitle: "盖比的娃娃屋",
        originalTitle: "Gabby's Dollhouse"
      })
    ).toEqual([]);
    expect(mikanQueries).toHaveLength(0);
    // Kanji-only Japanese anime (originalTitle differs from canonicalTitle in CJK) MUST hit Mikan
    await mikanGating.search(["咒术回战"], {
      mediaType: "tv",
      canonicalTitle: "咒术回战",
      originalTitle: "呪術廻戦"
    });
    expect(mikanQueries).toHaveLength(1);
  });
});
