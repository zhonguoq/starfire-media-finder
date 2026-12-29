import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { FetchLike } from "./tmdb.js";

export const ALLOWED_POSTER_HOSTS = ["image.tmdb.org", "lain.bgm.tv"] as const;
export const MAX_POSTER_BYTES = 1_500_000;
export const POSTER_TIMEOUT_MS = 4_000;
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;

export type PosterMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface FetchedPoster {
  dataBase64: string;
  mimeType: PosterMimeType;
  dataUri: string;
  byteLength: number;
  sourceUrl: string;
}

export interface PosterFetcherOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  cacheTtlMs?: number;
}

const VALID_POSTER_DATA_URI_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function hasUnsafeUrlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return /[()<>`"'\\\s]/.test(raw);
}

/**
 * Validates that a poster URL is an HTTPS URL on an exact allowlisted poster CDN host
 * with no embedded credentials and no Markdown/HTML-breaking characters.
 */
export function isAllowedPosterUrl(rawUrl?: string): string | undefined {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || hasUnsafeUrlChars(trimmed)) {
    return undefined;
  }
  try {
    const parsed = assertSafeOutboundUrl(trimmed, {
      allowedExactHosts: [...ALLOWED_POSTER_HOSTS],
      allowedHostSuffixes: []
    });
    if (parsed.port !== "" || parsed.hostname.endsWith(".")) {
      return undefined;
    }
    const serialized = parsed.toString();
    if (hasUnsafeUrlChars(serialized)) return undefined;
    return serialized;
  } catch {
    return undefined;
  }
}

export function isValidPosterDataUri(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.length > Math.ceil((MAX_POSTER_BYTES * 4) / 3) + 64) {
    return undefined;
  }
  return VALID_POSTER_DATA_URI_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Detects real image MIME type strictly from binary magic bytes.
 * Never trusts HTTP Content-Type headers; rejects SVG, HTML, scripts, and arbitrary bytes.
 */
export function detectImageMimeType(buf: Buffer): PosterMimeType | undefined {
  if (buf.byteLength < 12) return undefined;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

async function readBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  const contentLenHeader = res.headers.get("content-length");
  if (contentLenHeader) {
    const parsedLen = Number(contentLenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return undefined;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return undefined;
  }
  return Buffer.from(ab);
}

interface CacheEntry {
  value: FetchedPoster | null;
  expiresAt: number;
}

export class PosterFetcher {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: PosterFetcherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? POSTER_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MAX_POSTER_BYTES;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private getCached(key: string): FetchedPoster | null | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  private setCached(key: string, value: FetchedPoster | null): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(key)) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + this.cacheTtlMs
    });
  }

  /**
   * Fetches and validates an official poster image fail-open.
   * Never throws; returns `undefined` on disallowed URL, redirect, timeout, oversize, or invalid bytes.
   */
  async fetch(rawUrl?: string): Promise<FetchedPoster | undefined> {
    const cleanUrl = isAllowedPosterUrl(rawUrl);
    if (!cleanUrl) return undefined;

    const cached = this.getCached(cleanUrl);
    if (cached !== undefined) {
      return cached ?? undefined;
    }

    try {
      const res = await this.fetchImpl(cleanUrl, {
        method: "GET",
        headers: {
          Accept: "image/jpeg, image/png, image/webp",
          "User-Agent": "starfire-media-finder/1.3.0"
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs)
      });

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        this.setCached(cleanUrl, null);
        return undefined;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return undefined;
      }

      const bytes = await readBytesWithLimit(res, this.maxBytes);
      if (!bytes || bytes.byteLength === 0) {
        return undefined;
      }

      const mimeType = detectImageMimeType(bytes);
      if (!mimeType) {
        this.setCached(cleanUrl, null);
        return undefined;
      }

      const dataBase64 = bytes.toString("base64");
      const fetched: FetchedPoster = {
        dataBase64,
        mimeType,
        dataUri: `data:${mimeType};base64,${dataBase64}`,
        byteLength: bytes.byteLength,
        sourceUrl: cleanUrl
      };
      this.setCached(cleanUrl, fetched);
      return fetched;
    } catch {
      return undefined;
    }
  }
}
