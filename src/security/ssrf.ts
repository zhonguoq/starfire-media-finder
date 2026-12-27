import { isIP } from "node:net";

export const DEFAULT_ALLOWED_HOST_SUFFIXES = [
  "api.themoviedb.org",
  "image.tmdb.org",
  "api.bgm.tv",
  "lain.bgm.tv",
  "proapi.115.com",
  "passportapi.115.com",
  "open.115.com",
  "pan.baidu.com"
];

export interface UrlValidationOptions {
  allowedExactHosts?: string[];
  allowedHostSuffixes?: string[];
  allowLocalHosts?: string[];
  allowHttpForLocal?: boolean;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
  if (normalized.startsWith("fe80:")) return true; // Link-local
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (mapped.includes(".")) {
      return isPrivateOrReservedIpv4(mapped);
    }
    const parts = mapped.split(":");
    if (parts.length === 2) {
      const hi = Number.parseInt(parts[0]!, 16);
      const lo = Number.parseInt(parts[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }
  return false;
}

function normalizeHostForCheck(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

export function isCloudMetadataHost(hostname: string): boolean {
  const clean = normalizeHostForCheck(hostname);
  if (!clean) return false;
  if (clean === "metadata.google.internal" || clean === "metadata") return true;
  const ipVersion = isIP(clean);
  if (ipVersion === 4) {
    const [a, b] = clean.split(".").map(Number);
    return a === 169 && b === 254;
  }
  if (ipVersion === 6 && clean.startsWith("::ffff:")) {
    const mapped = clean.slice("::ffff:".length);
    if (mapped.includes(".")) {
      return isCloudMetadataHost(mapped);
    }
    const parts = mapped.split(":");
    if (parts.length === 2) {
      const hi = Number.parseInt(parts[0]!, 16);
      const lo = Number.parseInt(parts[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return ((hi >> 8) & 0xff) === 169 && (hi & 0xff) === 254;
      }
    }
  }
  return false;
}

export function isPrivateIpOrLoopbackHost(hostname: string): boolean {
  const clean = normalizeHostForCheck(hostname);
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    isCloudMetadataHost(clean)
  ) {
    return true;
  }
  const ipVersion = isIP(clean);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (ipVersion === 6) {
    return isPrivateOrReservedIpv6(clean);
  }
  return false;
}

export function assertSafeOutboundUrl(rawUrl: string, options: UrlValidationOptions = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid outbound URL: ${rawUrl}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("SSRF Guard blocked outbound URL containing embedded credentials");
  }

  const hostname = normalizeHostForCheck(parsed.hostname);
  const allowLocalHosts = (options.allowLocalHosts ?? []).map((h) => normalizeHostForCheck(h));
  const isExplicitlyAllowedLocal = allowLocalHosts.includes(hostname);

  if (parsed.protocol !== "https:") {
    const allowHttp =
      parsed.protocol === "http:" && options.allowHttpForLocal && isExplicitlyAllowedLocal;
    if (!allowHttp) {
      throw new Error(`Blocked non-HTTPS outbound URL protocol "${parsed.protocol}" for ${hostname}`);
    }
  }

  if (isPrivateIpOrLoopbackHost(hostname) && !isExplicitlyAllowedLocal) {
    throw new Error(`SSRF Guard blocked private/loopback/metadata host: ${hostname}`);
  }

  const exactHosts = (options.allowedExactHosts ?? []).map((h) => h.toLowerCase());
  const suffixes = (options.allowedHostSuffixes ?? DEFAULT_ALLOWED_HOST_SUFFIXES).map((s) =>
    s.toLowerCase()
  );

  const matched =
    isExplicitlyAllowedLocal ||
    exactHosts.includes(hostname) ||
    suffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));

  if (!matched) {
    throw new Error(`SSRF Guard blocked unallowlisted outbound host: ${hostname}`);
  }

  return parsed;
}
