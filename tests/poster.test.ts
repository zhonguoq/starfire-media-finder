import { describe, expect, it } from "vitest";
import {
  detectImageMimeType,
  isAllowedPosterUrl,
  isValidPosterDataUri,
  PosterFetcher
} from "../src/metadata/poster.js";

const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9
]);
const FAKE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
]);
const FAKE_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
]);

describe("Issue #1 (ADR-12): Secure PosterFetcher & allowlist validation", () => {
  it("enforces exact-host HTTPS poster URL allowlist and rejects SSRF / Markdown-breaking URLs", () => {
    expect(isAllowedPosterUrl("https://image.tmdb.org/t/p/w342/abc123.jpg")).toBe(
      "https://image.tmdb.org/t/p/w342/abc123.jpg"
    );
    expect(isAllowedPosterUrl("https://lain.bgm.tv/pic/cover/c/ab/cd/123.jpg")).toBe(
      "https://lain.bgm.tv/pic/cover/c/ab/cd/123.jpg"
    );

    // Reject HTTP, unallowlisted hosts, subdomains, IPv6/loopback, cloud metadata, non-default ports, trailing dots, userinfo, parens/whitespace
    for (const bad of [
      "http://image.tmdb.org/t/p/w342/abc.jpg",
      "https://evil.example.com/poster.jpg",
      "https://image.tmdb.org.evil.com/poster.jpg",
      "https://evil.image.tmdb.org/t/p/w342/abc.jpg",
      "https://sub.lain.bgm.tv/pic/cover/c/ab/cd/123.jpg",
      "https://image.tmdb.org:8443/t/p/w342/abc.jpg",
      "https://image.tmdb.org./t/p/w342/abc.jpg",
      "https://127.0.0.1/poster.jpg",
      "https://[::1]/poster.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://user:pass@image.tmdb.org/t/p/w342/abc.jpg",
      "https://image.tmdb.org/t/p/w342/abc.jpg)[evil](https://x.test",
      "https://image.tmdb.org/t/p/w342/abc.jpg\n![x](https://x.test)"
    ]) {
      expect(isAllowedPosterUrl(bad), `Expected rejection for ${bad}`).toBeUndefined();
    }
  });

  it("detects JPEG/PNG/WebP strictly from magic bytes and rejects HTML/SVG/text", () => {
    expect(detectImageMimeType(FAKE_JPEG)).toBe("image/jpeg");
    expect(detectImageMimeType(FAKE_PNG)).toBe("image/png");
    expect(detectImageMimeType(FAKE_WEBP)).toBe("image/webp");
    expect(detectImageMimeType(Buffer.from("<svg onload=alert(1)></svg>"))).toBeUndefined();
    expect(detectImageMimeType(Buffer.from("<html><body>not an image</body></html>"))).toBeUndefined();
    expect(detectImageMimeType(Buffer.from([0xff, 0xd8]))).toBeUndefined();
  });

  it("validates poster data URIs strictly and rejects SVG/script payloads", () => {
    const valid = `data:image/jpeg;base64,${FAKE_JPEG.toString("base64")}`;
    expect(isValidPosterDataUri(valid)).toBe(valid);
    expect(isValidPosterDataUri("data:image/svg+xml;base64,PHN2Zz4=")).toBeUndefined();
    expect(isValidPosterDataUri("javascript:alert(1)")).toBeUndefined();
    expect(isValidPosterDataUri("data:image/png;base64,abc\" onerror=\"alert(1)")).toBeUndefined();
  });

  it("fetches, validates magic bytes, caches hits, blocks redirects/oversize/spoofed bodies, and fails open", async () => {
    let fetchCount = 0;
    let seenRedirect: RequestRedirect | undefined;
    const fetcher = new PosterFetcher({
      fetchImpl: async (url, init) => {
        fetchCount += 1;
        seenRedirect = init?.redirect;
        if (url.includes("valid.jpg")) {
          return new Response(FAKE_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } });
        }
        if (url.includes("redirect.jpg")) {
          return new Response("", {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" }
          });
        }
        if (url.includes("spoof.jpg")) {
          return new Response("<html>not really jpeg</html>", {
            status: 200,
            headers: { "content-type": "image/jpeg" }
          });
        }
        if (url.includes("big-header.jpg")) {
          return new Response(FAKE_JPEG, {
            status: 200,
            headers: { "content-length": String(2_000_000) }
          });
        }
        if (url.includes("big-stream.jpg")) {
          return new Response(Buffer.concat([FAKE_JPEG, Buffer.alloc(1_600_000)]), { status: 200 });
        }
        throw new Error("Network timeout");
      }
    });

    // 1. Valid fetch + TTL cache hit
    const first = await fetcher.fetch("https://image.tmdb.org/t/p/w342/valid.jpg");
    expect(first?.mimeType).toBe("image/jpeg");
    expect(first?.dataBase64).toBe(FAKE_JPEG.toString("base64"));
    expect(first?.dataUri).toBe(`data:image/jpeg;base64,${FAKE_JPEG.toString("base64")}`);
    expect(seenRedirect).toBe("error");
    expect(fetchCount).toBe(1);

    const cached = await fetcher.fetch("https://image.tmdb.org/t/p/w342/valid.jpg");
    expect(cached).toEqual(first);
    expect(fetchCount).toBe(1);

    // 2. Disallowed host never calls fetch
    expect(await fetcher.fetch("https://evil.example/poster.jpg")).toBeUndefined();
    expect(fetchCount).toBe(1);

    // 3. 3xx redirect blocked fail-open
    expect(await fetcher.fetch("https://image.tmdb.org/t/p/w342/redirect.jpg")).toBeUndefined();

    // 4. Spoofed Content-Type with HTML body rejected
    expect(await fetcher.fetch("https://image.tmdb.org/t/p/w342/spoof.jpg")).toBeUndefined();

    // 5. Oversize Content-Length and oversize body rejected
    expect(await fetcher.fetch("https://image.tmdb.org/t/p/w342/big-header.jpg")).toBeUndefined();
    expect(await fetcher.fetch("https://image.tmdb.org/t/p/w342/big-stream.jpg")).toBeUndefined();

    // 6. Network error fails open (returns undefined, never throws)
    expect(await fetcher.fetch("https://lain.bgm.tv/pic/cover/c/error.jpg")).toBeUndefined();
  });

  it("enforces AbortSignal timeout, TTL expiration, and 50-entry bounded cache eviction", async () => {
    // 1. Real AbortSignal timeout fail-open
    let signalAborted = false;
    const slowFetcher = new PosterFetcher({
      timeoutMs: 25,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new Error("aborted by timeout"));
          });
        })
    });
    expect(await slowFetcher.fetch("https://image.tmdb.org/t/p/w342/slow.jpg")).toBeUndefined();
    expect(signalAborted).toBe(true);

    // 2. TTL expiration forces re-fetch after expiry
    let ttlCalls = 0;
    const ttlFetcher = new PosterFetcher({
      cacheTtlMs: 20,
      fetchImpl: async () => {
        ttlCalls += 1;
        return new Response(FAKE_PNG, { status: 200 });
      }
    });
    const r1 = await ttlFetcher.fetch("https://image.tmdb.org/t/p/w342/ttl.png");
    expect(r1?.mimeType).toBe("image/png");
    expect(ttlCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 35));
    const r2 = await ttlFetcher.fetch("https://image.tmdb.org/t/p/w342/ttl.png");
    expect(r2?.mimeType).toBe("image/png");
    expect(ttlCalls).toBe(2);

    // 3. Bounded 50-entry cache evicts oldest key when 51st unique URL is inserted
    let evictCalls = 0;
    const boundedFetcher = new PosterFetcher({
      fetchImpl: async () => {
        evictCalls += 1;
        return new Response(FAKE_WEBP, { status: 200 });
      }
    });
    for (let i = 0; i < 51; i += 1) {
      const res = await boundedFetcher.fetch(`https://image.tmdb.org/t/p/w342/item_${i}.webp`);
      expect(res?.mimeType).toBe("image/webp");
    }
    expect(evictCalls).toBe(51);
    // Entry 1..50 are still cached (no new fetch)
    await boundedFetcher.fetch("https://image.tmdb.org/t/p/w342/item_1.webp");
    expect(evictCalls).toBe(51);
    // Entry 0 was evicted -> re-fetching increments evictCalls to 52
    await boundedFetcher.fetch("https://image.tmdb.org/t/p/w342/item_0.webp");
    expect(evictCalls).toBe(52);
  });
});
