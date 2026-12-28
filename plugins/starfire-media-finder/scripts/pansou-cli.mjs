#!/usr/bin/env node
import { createRequire as __starfireCreateRequire } from 'node:module';
const require = __starfireCreateRequire(import.meta.url);

// src/config.ts
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// src/security/ssrf.ts
import { isIP } from "node:net";
var DEFAULT_ALLOWED_HOST_SUFFIXES = [
  "api.themoviedb.org",
  "image.tmdb.org",
  "api.bgm.tv",
  "lain.bgm.tv",
  "proapi.115.com",
  "passportapi.115.com",
  "open.115.com",
  "pan.baidu.com"
];
function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}
function isPrivateOrReservedIpv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe80:")) return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (mapped.includes(".")) {
      return isPrivateOrReservedIpv4(mapped);
    }
    const parts = mapped.split(":");
    if (parts.length === 2) {
      const hi = Number.parseInt(parts[0], 16);
      const lo = Number.parseInt(parts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${hi >> 8 & 255}.${hi & 255}.${lo >> 8 & 255}.${lo & 255}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }
  return false;
}
function normalizeHostForCheck(hostname) {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}
function isCloudMetadataHost(hostname) {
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
      const hi = Number.parseInt(parts[0], 16);
      const lo = Number.parseInt(parts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return (hi >> 8 & 255) === 169 && (hi & 255) === 254;
      }
    }
  }
  return false;
}
function isPrivateIpOrLoopbackHost(hostname) {
  const clean = normalizeHostForCheck(hostname);
  if (clean === "localhost" || clean.endsWith(".localhost") || isCloudMetadataHost(clean)) {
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
function assertSafeOutboundUrl(rawUrl, options = {}) {
  let parsed;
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
    const allowHttp = parsed.protocol === "http:" && options.allowHttpForLocal && isExplicitlyAllowedLocal;
    if (!allowHttp) {
      throw new Error(`Blocked non-HTTPS outbound URL protocol "${parsed.protocol}" for ${hostname}`);
    }
  }
  if (isPrivateIpOrLoopbackHost(hostname) && !isExplicitlyAllowedLocal) {
    throw new Error(`SSRF Guard blocked private/loopback/metadata host: ${hostname}`);
  }
  const exactHosts = (options.allowedExactHosts ?? []).map((h) => h.toLowerCase());
  const suffixes = (options.allowedHostSuffixes ?? DEFAULT_ALLOWED_HOST_SUFFIXES).map(
    (s) => s.toLowerCase()
  );
  const matched = isExplicitlyAllowedLocal || exactHosts.includes(hostname) || suffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
  if (!matched) {
    throw new Error(`SSRF Guard blocked unallowlisted outbound host: ${hostname}`);
  }
  return parsed;
}

// src/config.ts
var ALLOWED_PROXY_PROTOCOLS = /* @__PURE__ */ new Set(["http:", "https:", "socks5:", "socks5h:"]);
var RELEASE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
var RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;
var PLUGIN_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
var CHANNEL_NAME_RE = /^[A-Za-z0-9_]{2,64}$/;
var VALID_SOURCE_TYPES = /* @__PURE__ */ new Set([
  "pan115",
  "baidu",
  "magnet",
  "ed2k",
  "quark",
  "other"
]);
function sanitizeSourceFilter(raw) {
  const list = typeof raw === "string" ? raw.split(",").map((s) => s.trim().toLowerCase()) : Array.isArray(raw) ? raw.filter((x) => typeof x === "string").map((s) => s.trim().toLowerCase()) : null;
  if (!list) return void 0;
  const filtered = Array.from(
    new Set(list.filter((s) => VALID_SOURCE_TYPES.has(s)))
  );
  return filtered.length > 0 ? filtered : void 0;
}
function sanitizePanSouChannels(raw) {
  const list = typeof raw === "string" ? raw.split(",").map((s) => s.trim()) : Array.isArray(raw) ? raw.filter((x) => typeof x === "string").map((s) => s.trim()) : null;
  if (!list) return void 0;
  const filtered = Array.from(new Set(list.filter((s) => CHANNEL_NAME_RE.test(s)))).slice(0, 50);
  return filtered.length > 0 ? filtered : void 0;
}
function isValidReleaseRepo(raw) {
  const trimmed = raw?.trim() ?? "";
  if (!RELEASE_REPO_RE.test(trimmed)) return false;
  const parts = trimmed.split("/");
  return parts.length === 2 && parts.every((seg) => seg !== "." && seg !== ".." && !seg.includes(".."));
}
function isValidReleaseTag(raw) {
  const trimmed = raw?.trim() ?? "";
  if (!RELEASE_TAG_RE.test(trimmed)) return false;
  return trimmed !== "." && trimmed !== ".." && !trimmed.includes("..");
}
function sanitizePanSouProxyUrl(raw) {
  const trimmed = raw?.trim();
  if (!trimmed) return void 0;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) return void 0;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    if (!host || isCloudMetadataHost(host)) return void 0;
    return parsed.toString();
  } catch {
    return void 0;
  }
}
function parsePanSouMode(raw) {
  if (typeof raw !== "string") return void 0;
  const v = raw.trim().toLowerCase();
  if (v === "managed" || v === "remote" || v === "demo") return v;
  return void 0;
}
function sanitizeEnabledPlugins(raw) {
  if (typeof raw === "string") {
    const items = raw.split(",").map((s) => s.trim()).filter((s) => PLUGIN_NAME_RE.test(s));
    return items.length > 0 ? items : void 0;
  }
  if (Array.isArray(raw)) {
    const items = raw.filter((x) => typeof x === "string").map((s) => s.trim()).filter((s) => PLUGIN_NAME_RE.test(s));
    return items.length > 0 ? items : void 0;
  }
  return void 0;
}
function buildBangumiUserAgent(env = process.env) {
  const devId = (env.BANGUMI_DEV_ID || "starfire-dev").trim();
  const appName = (env.BANGUMI_APP_NAME || "starfire-media-finder").trim();
  const version = (env.BANGUMI_APP_VERSION || "1.3.0").trim();
  const appUrl = (env.BANGUMI_APP_URL || "https://github.com/starfire-dev/media-seacher-starfire").trim();
  return `${devId}/${appName}/${version} (${appUrl})`;
}
function readRuntimeFileConfig(dataDir) {
  if (!dataDir) return {};
  const filePath = join(dataDir, "config.json");
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return {
      pansouMode: parsePanSouMode(raw.pansouMode),
      pansouBaseUrl: typeof raw.pansouBaseUrl === "string" ? raw.pansouBaseUrl.trim() || void 0 : void 0,
      pansouBinaryPath: typeof raw.pansouBinaryPath === "string" ? raw.pansouBinaryPath.trim() || void 0 : void 0,
      pansouReleaseRepo: typeof raw.pansouReleaseRepo === "string" && isValidReleaseRepo(raw.pansouReleaseRepo) ? raw.pansouReleaseRepo.trim() : void 0,
      pansouReleaseTag: typeof raw.pansouReleaseTag === "string" && isValidReleaseTag(raw.pansouReleaseTag) ? raw.pansouReleaseTag.trim() : void 0,
      pansouIdleTtlMs: typeof raw.pansouIdleTtlMs === "number" && Number.isFinite(raw.pansouIdleTtlMs) && raw.pansouIdleTtlMs >= 0 ? raw.pansouIdleTtlMs : void 0,
      pansouEnabledPlugins: sanitizeEnabledPlugins(raw.pansouEnabledPlugins),
      pansouChannels: sanitizePanSouChannels(raw.pansouChannels),
      pansouProxy: typeof raw.pansouProxy === "string" ? sanitizePanSouProxyUrl(raw.pansouProxy) : void 0,
      defaultSourceFilter: sanitizeSourceFilter(raw.defaultSourceFilter),
      enableDirectMagnetProviders: typeof raw.enableDirectMagnetProviders === "boolean" ? raw.enableDirectMagnetProviders : void 0,
      customSearchProviders: Array.isArray(raw.customSearchProviders) ? raw.customSearchProviders.filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean) : void 0,
      enableNicheProvider: typeof raw.enableNicheProvider === "boolean" ? raw.enableNicheProvider : void 0,
      nicheProviderUrl: typeof raw.nicheProviderUrl === "string" ? raw.nicheProviderUrl.trim() || void 0 : void 0,
      pan115DefaultCid: typeof raw.pan115DefaultCid === "string" && /^\d+$/.test(raw.pan115DefaultCid.trim()) ? raw.pan115DefaultCid.trim() : void 0,
      pan115RootConfigured: typeof raw.pan115RootConfigured === "boolean" ? raw.pan115RootConfigured : void 0,
      pan115DefaultFolderLabel: typeof raw.pan115DefaultFolderLabel === "string" ? raw.pan115DefaultFolderLabel.trim().slice(0, 120) || void 0 : void 0,
      pan115DefaultRemoteAccess: raw.pan115DefaultRemoteAccess === "tunnel" || raw.pan115DefaultRemoteAccess === "local" ? raw.pan115DefaultRemoteAccess : void 0,
      baiduDefaultTargetPath: typeof raw.baiduDefaultTargetPath === "string" ? raw.baiduDefaultTargetPath.trim() || void 0 : void 0,
      httpTimeoutMs: typeof raw.httpTimeoutMs === "number" && Number.isFinite(raw.httpTimeoutMs) && raw.httpTimeoutMs > 0 ? raw.httpTimeoutMs : void 0,
      pansouTimeoutMs: typeof raw.pansouTimeoutMs === "number" && Number.isFinite(raw.pansouTimeoutMs) && raw.pansouTimeoutMs > 0 ? raw.pansouTimeoutMs : void 0
    };
  } catch {
    return {};
  }
}
function loadConfig(env = process.env) {
  const dataDir = env.STARFIRE_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim() || void 0;
  const fileCfg = readRuntimeFileConfig(dataDir);
  const envCustomProviders = (env.CUSTOM_SEARCH_PROVIDERS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const customSearchProviders = envCustomProviders.length > 0 ? envCustomProviders : fileCfg.customSearchProviders ?? [];
  const envHttpTimeout = env.STARFIRE_HTTP_TIMEOUT_MS ? Number(env.STARFIRE_HTTP_TIMEOUT_MS) : void 0;
  const envPansouTimeout = env.STARFIRE_PANSOU_TIMEOUT_MS ? Number(env.STARFIRE_PANSOU_TIMEOUT_MS) : void 0;
  const envRemote = env.STARFIRE_PAN115_REMOTE_ACCESS?.trim().toLowerCase();
  const pan115DefaultRemoteAccess = envRemote === "tunnel" || envRemote === "local" ? envRemote : fileCfg.pan115DefaultRemoteAccess ?? "local";
  const envDefaultCid = env.PAN115_DEFAULT_CID?.trim();
  const envCidValid = Boolean(envDefaultCid && /^\d+$/.test(envDefaultCid));
  const pan115DefaultCid = envCidValid ? envDefaultCid : fileCfg.pan115DefaultCid ?? "0";
  const pan115RootConfigured = envCidValid || fileCfg.pan115RootConfigured === true;
  const envOverridesFileCid = envCidValid && fileCfg.pan115DefaultCid !== void 0 && envDefaultCid !== fileCfg.pan115DefaultCid;
  const pan115DefaultFolderLabel = envOverridesFileCid ? pan115DefaultCid === "0" ? "/" : void 0 : fileCfg.pan115DefaultFolderLabel || (pan115DefaultCid === "0" ? "/" : void 0);
  const pansouBaseUrl = env.PANSOU_BASE_URL?.trim() || fileCfg.pansouBaseUrl || void 0;
  const explicitMode = parsePanSouMode(env.STARFIRE_PANSOU_MODE) ?? fileCfg.pansouMode;
  const pansouMode = explicitMode ?? (pansouBaseUrl || customSearchProviders.length > 0 ? "remote" : "managed");
  const envReleaseRepo = env.STARFIRE_PANSOU_RELEASE_REPO?.trim();
  const pansouReleaseRepo = envReleaseRepo && isValidReleaseRepo(envReleaseRepo) ? envReleaseRepo : fileCfg.pansouReleaseRepo ?? "zhonguoq/starfire-media-finder";
  const envReleaseTag = env.STARFIRE_PANSOU_RELEASE_TAG?.trim();
  const pansouReleaseTag = envReleaseTag && isValidReleaseTag(envReleaseTag) ? envReleaseTag : fileCfg.pansouReleaseTag ?? "pansou-bin-latest";
  const rawEnvIdleTtl = env.STARFIRE_PANSOU_IDLE_TTL_MS?.trim();
  const envIdleTtl = rawEnvIdleTtl !== void 0 && rawEnvIdleTtl !== "" ? Number(rawEnvIdleTtl) : void 0;
  const pansouIdleTtlMs = envIdleTtl !== void 0 && Number.isFinite(envIdleTtl) && envIdleTtl >= 0 ? envIdleTtl : fileCfg.pansouIdleTtlMs ?? 9e4;
  const pansouEnabledPlugins = sanitizeEnabledPlugins(env.STARFIRE_PANSOU_ENABLED_PLUGINS) ?? fileCfg.pansouEnabledPlugins;
  const pansouChannels = sanitizePanSouChannels(env.STARFIRE_PANSOU_CHANNELS) ?? fileCfg.pansouChannels;
  const defaultSourceFilter = sanitizeSourceFilter(env.STARFIRE_DEFAULT_SOURCES) ?? fileCfg.defaultSourceFilter;
  const enableDirectMagnetProviders = env.STARFIRE_ENABLE_DIRECT_MAGNET_PROVIDERS !== void 0 ? env.STARFIRE_ENABLE_DIRECT_MAGNET_PROVIDERS.trim().toLowerCase() !== "false" : fileCfg.enableDirectMagnetProviders ?? true;
  const pansouProxy = sanitizePanSouProxyUrl(env.STARFIRE_PANSOU_PROXY) ?? fileCfg.pansouProxy ?? sanitizePanSouProxyUrl(
    env.ALL_PROXY ?? env.all_proxy ?? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy
  );
  const pansouAutoDownload = env.STARFIRE_PANSOU_AUTO_DOWNLOAD !== void 0 ? env.STARFIRE_PANSOU_AUTO_DOWNLOAD.trim().toLowerCase() !== "false" : true;
  return {
    dataDir,
    pansouMode,
    pansouBaseUrl,
    pansouBinaryPath: env.STARFIRE_PANSOU_BIN?.trim() || fileCfg.pansouBinaryPath || void 0,
    pansouReleaseRepo,
    pansouReleaseTag,
    pansouIdleTtlMs,
    pansouEnabledPlugins,
    pansouChannels,
    pansouProxy,
    pansouAutoDownload,
    defaultSourceFilter,
    enableDirectMagnetProviders,
    customSearchProviders,
    bangumiUserAgent: buildBangumiUserAgent(env),
    enableNicheProvider: env.STARFIRE_ENABLE_NICHE_PROVIDER !== void 0 ? env.STARFIRE_ENABLE_NICHE_PROVIDER === "true" : Boolean(fileCfg.enableNicheProvider),
    nicheProviderUrl: env.STARFIRE_NICHE_PROVIDER_URL?.trim() || fileCfg.nicheProviderUrl || void 0,
    pan115DefaultCid,
    pan115RootConfigured,
    pan115DefaultFolderLabel,
    pan115DefaultRemoteAccess,
    baiduDefaultTargetPath: env.BAIDU_DEFAULT_TARGET_PATH?.trim() || fileCfg.baiduDefaultTargetPath || "/StarfireDownloads",
    metadataCacheTtlMs: Number(env.STARFIRE_CACHE_TTL_MS || 15 * 60 * 1e3),
    httpTimeoutMs: envHttpTimeout && Number.isFinite(envHttpTimeout) && envHttpTimeout > 0 ? envHttpTimeout : fileCfg.httpTimeoutMs ?? 1e4,
    pansouTimeoutMs: envPansouTimeout && Number.isFinite(envPansouTimeout) && envPansouTimeout > 0 ? envPansouTimeout : fileCfg.pansouTimeoutMs ?? 25e3,
    keychainServiceName: env.STARFIRE_KEYCHAIN_SERVICE?.trim() || "starfire-media-finder"
  };
}

// src/search/managed-pansou.ts
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync as existsSync2,
  lstatSync,
  mkdirSync as mkdirSync2,
  mkdtempSync,
  readFileSync as readFileSync2,
  renameSync as renameSync2,
  rmSync,
  statSync,
  writeFileSync as writeFileSync2
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join as join2, posix } from "node:path";

// src/security/redactor.ts
var REDACTED = "[REDACTED]";
var REDACTION_RULES = [
  {
    name: "baidu_bduss",
    pattern: /(BDUSS\s*=\s*)([^\s;,"'&]+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "baidu_stoken",
    pattern: /(STOKEN\s*=\s*)([^\s;,"'&]+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "baidu_bdstoken",
    pattern: /(bdstoken\s*[=:]\s*["']?)([A-Za-z0-9._-]{8,})(["']?)/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "pan115_uid_cookie_triplet",
    pattern: /(\buid\s*=\s*)(\d+_[A-Za-z0-9]+_\d+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_uid_cookie_long",
    pattern: /(\bUID\s*=\s*)([A-Za-z0-9._-]{12,})/g,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_cid_cookie",
    pattern: /(\bCID\s*=\s*)([A-Za-z0-9._-]{12,})/g,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_seid_cookie",
    pattern: /(\bSEID\s*=\s*)([A-Za-z0-9._-]{12,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_kid_cookie",
    pattern: /(\bKID\s*=\s*)([A-Za-z0-9._-]{12,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_json_uid",
    pattern: /("UID"\s*:\s*")(\d+_[A-Za-z0-9]+_\d+|[A-Za-z0-9._-]{12,})(")/g,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "pan115_json_cid",
    pattern: /("CID"\s*:\s*")(?=[A-Za-z0-9._-]{16,}")(?=.*[A-Za-z])([A-Za-z0-9._-]+)(")/g,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "bearer_token",
    pattern: /(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "basic_auth_token",
    pattern: /(Basic\s+)([A-Za-z0-9+/=]{8,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "url_userinfo_password",
    pattern: /((?:https?|socks5h?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "json_secret_fields",
    pattern: /("(?:refresh_token|access_token|api_key|apiKey|bduss|stoken|cookie|pan115_cookie|pan115_access_token|pan115_refresh_token|baidu_bduss|baidu_stoken|tmdb_api_key|tmdb_bearer_token|bgm_pat|seid|kid|authorization|token|client_secret)"\s*:\s*")([^"]+)(")/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "kv_secret_fields",
    pattern: /(\b(?:refresh_token|access_token|api_key|TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_COOKIE|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID)\s*[=:]\s*)([^\s&;,"']+)/gi,
    replacement: `$1${REDACTED}`
  }
];
function redactString(input) {
  let output = input;
  for (const rule of REDACTION_RULES) {
    output = output.replace(rule.pattern, rule.replacement);
  }
  return output;
}
var SENSITIVE_KEY_PATTERN = /^(?:bduss|stoken|bdstoken|cookie|pan115_?cookie|pan115_?access_?token|pan115_?refresh_?token|baidu_?bduss|baidu_?stoken|tmdb_?api_?key|tmdb_?bearer_?token|seid|kid|authorization|refresh_?token|access_?token|api_?key|client_?secret|bgm_?pat|password|secret)$/i;
var PAN115_UID_VALUE_PATTERN = /^(?:\d+_[A-Za-z0-9]+_\d+|[A-Za-z0-9._-]{12,})$/;
var PAN115_CID_VALUE_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9._-]{16,}$/;
function redactUnknown(value) {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && v.length > 0) {
        if (SENSITIVE_KEY_PATTERN.test(k) || k === "UID" && PAN115_UID_VALUE_PATTERN.test(v) || k === "CID" && PAN115_CID_VALUE_PATTERN.test(v)) {
          out[k] = REDACTED;
          continue;
        }
      }
      out[k] = redactUnknown(v);
    }
    return out;
  }
  return value;
}

// src/search/pansou.ts
function detectSourceType(url, hintType) {
  const lowerHint = (hintType ?? "").toLowerCase();
  const lowerUrl = url.toLowerCase();
  if (lowerHint.includes("115") || /https?:\/\/(?:115|anxia|115cdn)\.com\//i.test(lowerUrl)) {
    return "pan115";
  }
  if (lowerHint.includes("baidu") || /https?:\/\/pan\.baidu\.com\//i.test(lowerUrl)) {
    return "baidu";
  }
  if (lowerHint.includes("magnet") || lowerUrl.startsWith("magnet:?")) {
    return "magnet";
  }
  if (lowerHint.includes("ed2k") || lowerUrl.startsWith("ed2k://")) {
    return "ed2k";
  }
  if (lowerHint.includes("quark") || /https?:\/\/pan\.quark\.cn\//i.test(lowerUrl)) {
    return "quark";
  }
  return "other";
}
function extractCodeFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const code = (parsed.searchParams.get("pwd") ?? parsed.searchParams.get("password") ?? "").trim();
    if (!code) return void 0;
    const cleaned = code.replace(/[^A-Za-z0-9].*$/, "");
    return cleaned.length > 0 && cleaned.length <= 16 ? cleaned : void 0;
  } catch {
    return void 0;
  }
}
function parsePanSouResponse(payload, providerName = "pansou") {
  const items = [];
  const data = payload?.data;
  if (!data) {
    return items;
  }
  if (data.merged_by_type && typeof data.merged_by_type === "object") {
    for (const [bucketType, entries] of Object.entries(data.merged_by_type)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const url = (entry.url ?? entry.link ?? "").trim();
        if (!url) continue;
        const title = (entry.note ?? entry.title ?? entry.name ?? "").trim();
        if (!title) continue;
        const sizeBytes = typeof entry.size === "number" ? entry.size : void 0;
        const sizeLabel = typeof entry.size === "string" ? entry.size : void 0;
        const extractCode = (entry.password ?? entry.pwd ?? entry.code)?.trim() || extractCodeFromUrl(url) || void 0;
        items.push({
          provider: providerName,
          title,
          url,
          extractCode,
          sourceType: detectSourceType(url, entry.type ?? bucketType),
          sizeBytes,
          sizeLabel,
          fileCount: typeof entry.file_count === "number" ? entry.file_count : void 0,
          fileNames: Array.isArray(entry.files) ? entry.files : void 0,
          updatedAt: entry.datetime ?? entry.time,
          channel: entry.source ?? entry.channel
        });
      }
    }
  }
  if (Array.isArray(data.results)) {
    for (const group of data.results) {
      const groupTitle = (group.title ?? "").trim();
      if (!Array.isArray(group.links)) continue;
      for (const link of group.links) {
        const url = (link.url ?? "").trim();
        if (!url || !groupTitle) continue;
        items.push({
          provider: providerName,
          title: groupTitle,
          url,
          extractCode: link.password?.trim() || extractCodeFromUrl(url) || void 0,
          sourceType: detectSourceType(url, link.type),
          updatedAt: group.datetime,
          channel: group.channel
        });
      }
    }
  }
  return items;
}

// src/search/managed-pansou.ts
var DEFAULT_PANSOU_RELEASE_REPO = "zhonguoq/starfire-media-finder";
var DEFAULT_PANSOU_RELEASE_TAG = "pansou-bin-latest";
var DEFAULT_PANSOU_STARTUP_TIMEOUT_MS = 8e3;
var MAX_PANSOU_ARCHIVE_BYTES = 64 * 1024 * 1024;
var MAX_DOWNLOAD_REDIRECTS = 5;
var ALLOWED_GITHUB_DOWNLOAD_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com"
];
var DEFAULT_PANSOU_ENABLED_PLUGINS = [
  "dyyjpro",
  "duoduo",
  "djgou",
  "feikuai",
  "gaoqing888",
  "hdmoli",
  "haitunsou",
  "hunhepan",
  "ikantv",
  "jutoushe",
  "kkv",
  "dy4k",
  "libvio",
  "lingjisp",
  "lou1",
  "melost",
  "meitizy",
  "miosou",
  "nyaa",
  "ouge",
  "panlian",
  "pansearch",
  "qqpd",
  "quark4k",
  "quarksoo",
  "quarktv",
  "sousou",
  "thepiratebay",
  "ting77",
  "wanou",
  "weibo",
  "xb6v",
  "xiaokupan",
  "xiaozhang",
  "xiaoyu",
  "yingso",
  "yulinshufa",
  "yunso",
  "yunsou",
  "zlxapp",
  "zxzj",
  "rrbt",
  "quarkres",
  "diduan",
  "huban",
  "labi",
  "muou",
  "shandian",
  "zhizhen",
  "clxiong",
  "cyg",
  "jsnoteclub",
  "duanjuw",
  "dyyj",
  "nsgame",
  "cldi",
  "clmao",
  "susu",
  "u3c3",
  "5266ys",
  "dygang",
  "leso",
  "btbtlb",
  "aipan",
  "sopanya",
  "hjzhencai",
  "pan365",
  "buerchen",
  "erxiaopan",
  "488run",
  "woniu"
];
var SAFE_SYSTEM_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT"
];
var SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
var PLUGIN_NAME_RE2 = /^[A-Za-z0-9_-]{1,64}$/;
var MAX_OUTPUT_TAIL_CHARS = 4096;
function resolvePanSouPlatformAsset(platform = process.platform, arch = process.arch) {
  const pair = `${platform}-${arch}`;
  switch (pair) {
    case "darwin-arm64":
      return {
        key: "darwin-arm64",
        platform,
        arch,
        assetName: "pansou-darwin-arm64.tar.gz",
        archiveType: "tar.gz",
        binaryName: "pansou"
      };
    case "darwin-x64":
      return {
        key: "darwin-x64",
        platform,
        arch,
        assetName: "pansou-darwin-x64.tar.gz",
        archiveType: "tar.gz",
        binaryName: "pansou"
      };
    case "linux-x64":
      return {
        key: "linux-x64",
        platform,
        arch,
        assetName: "pansou-linux-x64.tar.gz",
        archiveType: "tar.gz",
        binaryName: "pansou"
      };
    case "linux-arm64":
      return {
        key: "linux-arm64",
        platform,
        arch,
        assetName: "pansou-linux-arm64.tar.gz",
        archiveType: "tar.gz",
        binaryName: "pansou"
      };
    case "win32-x64":
      return {
        key: "win32-x64",
        platform,
        arch,
        assetName: "pansou-win32-x64.zip",
        archiveType: "zip",
        binaryName: "pansou.exe"
      };
    default:
      throw new Error(
        `Unsupported platform for built-in PanSou binary: ${platform}/${arch}. Configure PANSOU_BASE_URL or STARFIRE_PANSOU_BIN instead.`
      );
  }
}
function getPanSouPaths(dataDir, platform = process.platform) {
  const rootDir = dataDir?.trim() || join2(homedir(), ".starfire-media-finder");
  const binDir = join2(rootDir, "bin");
  const binaryName = platform === "win32" ? "pansou.exe" : "pansou";
  return {
    rootDir,
    binDir,
    binaryPath: join2(binDir, binaryName),
    metaPath: join2(binDir, "pansou-meta.json"),
    cacheDir: join2(rootDir, "pansou-cache")
  };
}
function readBinaryMeta(metaPath) {
  if (!existsSync2(metaPath)) return void 0;
  try {
    const raw = JSON.parse(readFileSync2(metaPath, "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.tag !== "string" || typeof raw.sha256 !== "string") {
      return void 0;
    }
    return raw;
  } catch {
    return void 0;
  }
}
function writeBinaryMetaAtomic(metaPath, meta) {
  const tmp = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync2(tmp, `${JSON.stringify(meta, null, 2)}
`, "utf8");
    renameSync2(tmp, metaPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
function parseChecksumsTxt(raw) {
  const out = /* @__PURE__ */ new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const filename = match[2].replace(/^\.\//, "");
    const existing = out.get(filename);
    if (existing && existing !== hash) {
      throw new Error(`Conflicting duplicate checksum entries in checksums.txt for ${filename}`);
    }
    out.set(filename, hash);
  }
  return out;
}
async function readResponseBytesWithLimit(res, maxBytes) {
  const contentLenHeader = res.headers.get("content-length");
  if (contentLenHeader) {
    const parsedLen = Number(contentLenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`PanSou download rejected: Content-Length ${parsedLen} exceeds limit ${maxBytes} bytes`);
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {
          });
          throw new Error(`PanSou download rejected: response exceeded limit ${maxBytes} bytes`);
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
    throw new Error(`PanSou download rejected: response exceeded limit ${maxBytes} bytes`);
  }
  return Buffer.from(ab);
}
async function fetchVerifiedGithubResource(initialUrl, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_PANSOU_ARCHIVE_BYTES;
  const timeoutMs = options.timeoutMs ?? 6e4;
  const maxRedirects = options.maxRedirects ?? MAX_DOWNLOAD_REDIRECTS;
  const deadline = Date.now() + timeoutMs;
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertSafeOutboundUrl(currentUrl, {
      allowedExactHosts: ALLOWED_GITHUB_DOWNLOAD_HOSTS,
      allowedHostSuffixes: []
    });
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`PanSou download timed out after ${timeoutMs}ms`);
    }
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "*/*",
        "User-Agent": "starfire-media-finder/pansou-provisioner"
      },
      signal: AbortSignal.timeout(remainingMs)
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {
      });
      if (!location) {
        throw new Error(`PanSou download redirect (HTTP ${res.status}) missing Location header`);
      }
      if (hop === maxRedirects) {
        throw new Error(`PanSou download exceeded max redirects (${maxRedirects})`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {
      });
      throw new Error(`PanSou download failed: HTTP ${res.status} for ${currentUrl}`);
    }
    return await readResponseBytesWithLimit(res, maxBytes);
  }
  throw new Error(`PanSou download exceeded max redirects (${maxRedirects})`);
}
function validateArchiveEntryName(entryRaw, expectedBinaryName) {
  const entry = entryRaw.trim();
  if (!entry) return;
  if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
    throw new Error(`Unsafe archive entry (absolute path): ${entry}`);
  }
  const normalizedPosix = entry.replace(/\\/g, "/");
  const segments = normalizedPosix.split("/");
  if (segments.includes("..")) {
    throw new Error(`Unsafe archive entry (path traversal): ${entry}`);
  }
  const canonical = posix.normalize(normalizedPosix).replace(/^\.\//, "");
  if (canonical !== expectedBinaryName) {
    throw new Error(
      `Unexpected archive entry "${entry}" (expected strictly "${expectedBinaryName}")`
    );
  }
}
function extractVerifiedArchive(archivePath, archiveType, expectedBinaryName, destBinaryPath) {
  const listArgs = archiveType === "tar.gz" ? ["-tzf", archivePath] : ["-tf", archivePath];
  const listing = execFileSync("tar", listArgs, { encoding: "utf8" });
  const entries = listing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error("PanSou archive is empty");
  }
  for (const entry of entries) {
    validateArchiveEntryName(entry, expectedBinaryName);
  }
  if (entries.length > 1) {
    throw new Error(`PanSou archive contains multiple entries (${entries.length}); expected 1 binary`);
  }
  const stageDir = mkdtempSync(join2(tmpdir(), "starfire-pansou-extract-"));
  const tmpDest = `${destBinaryPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    const extractArgs = archiveType === "tar.gz" ? ["-xzf", archivePath, "-C", stageDir] : ["-xf", archivePath, "-C", stageDir];
    execFileSync("tar", extractArgs);
    const extractedPath = join2(stageDir, expectedBinaryName);
    if (!existsSync2(extractedPath)) {
      throw new Error(`Extracted archive missing expected binary "${expectedBinaryName}"`);
    }
    const lst = lstatSync(extractedPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Extracted entry "${expectedBinaryName}" is not a regular file`);
    }
    chmodSync(extractedPath, 493);
    copyFileSync(extractedPath, tmpDest);
    chmodSync(tmpDest, 493);
    renameSync2(tmpDest, destBinaryPath);
  } catch (err) {
    rmSync(tmpDest, { force: true });
    throw err;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
var downloadMutexByPath = /* @__PURE__ */ new Map();
async function ensurePanSouBinary(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const paths = getPanSouPaths(options.dataDir, platform);
  if (options.explicitBinaryPath?.trim()) {
    const explicit = options.explicitBinaryPath.trim();
    if (!existsSync2(explicit)) {
      throw new Error(`Configured STARFIRE_PANSOU_BIN does not exist: ${explicit}`);
    }
    const st = statSync(explicit);
    if (!st.isFile()) {
      throw new Error(`Configured STARFIRE_PANSOU_BIN is not a file: ${explicit}`);
    }
    return { binaryPath: explicit, source: "custom", paths };
  }
  const repo = options.releaseRepo ?? DEFAULT_PANSOU_RELEASE_REPO;
  const tag = options.releaseTag ?? DEFAULT_PANSOU_RELEASE_TAG;
  if (!isValidReleaseRepo(repo)) {
    throw new Error(`Invalid PanSou releaseRepo "${repo}": expected owner/repo without traversal`);
  }
  if (!isValidReleaseTag(tag)) {
    throw new Error(`Invalid PanSou releaseTag "${tag}": contains disallowed characters or traversal`);
  }
  const cachedIsRegularFile = (() => {
    if (!existsSync2(paths.binaryPath)) return false;
    try {
      const lst = lstatSync(paths.binaryPath);
      return !lst.isSymbolicLink() && lst.isFile();
    } catch {
      return false;
    }
  })();
  if (!options.forceUpdate && !options.checkForUpdate && cachedIsRegularFile) {
    const existingMeta = readBinaryMeta(paths.metaPath);
    if (!options.releaseTag || existingMeta?.tag === tag) {
      return { binaryPath: paths.binaryPath, source: "cached", meta: existingMeta, paths };
    }
  }
  if (options.autoDownload === false) {
    throw new Error(
      "PanSou \u4E8C\u8FDB\u5236\u5C1A\u672A\u4E0B\u8F7D\u4E14\u5DF2\u7981\u7528\u81EA\u52A8\u4E0B\u8F7D\uFF08STARFIRE_PANSOU_AUTO_DOWNLOAD=false\uFF09\u3002\u8BF7\u8FD0\u884C pansou-cli update \u6216\u914D\u7F6E PANSOU_BASE_URL / STARFIRE_PANSOU_BIN\u3002"
    );
  }
  const modeKey = options.forceUpdate ? "force" : options.checkForUpdate ? "check" : "normal";
  const inflightKey = `${paths.binaryPath}|${repo}|${tag}|${platform}-${arch}|${modeKey}`;
  const existingFlight = downloadMutexByPath.get(inflightKey);
  if (existingFlight) {
    return existingFlight;
  }
  const job = (async () => {
    const asset = resolvePanSouPlatformAsset(platform, arch);
    const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;
    const timeoutMs = options.timeoutMs ?? 6e4;
    options.onProgress?.(`[pansou] \u6B63\u5728\u4ECE ${repo}@${tag} \u83B7\u53D6 ${asset.key} \u7248\u672C\u6E05\u5355...`);
    const [manifestBuf, checksumsBuf] = await Promise.all([
      fetchVerifiedGithubResource(`${baseUrl}/manifest.json`, {
        fetchImpl: options.fetchImpl,
        maxBytes: 1024 * 1024,
        timeoutMs
      }),
      fetchVerifiedGithubResource(`${baseUrl}/checksums.txt`, {
        fetchImpl: options.fetchImpl,
        maxBytes: 1024 * 1024,
        timeoutMs
      })
    ]);
    const manifest = JSON.parse(manifestBuf.toString("utf8"));
    const manifestAsset = manifest?.assets?.[asset.key];
    if (!manifestAsset || manifestAsset.filename !== asset.assetName) {
      throw new Error(
        `PanSou release manifest missing expected asset for ${asset.key} (${asset.assetName})`
      );
    }
    const checksumsMap = parseChecksumsTxt(checksumsBuf.toString("utf8"));
    const checksumFromTxt = checksumsMap.get(asset.assetName);
    const checksumFromManifest = manifestAsset.sha256?.toLowerCase();
    if (!checksumFromManifest || !SHA256_HEX_RE.test(checksumFromManifest)) {
      throw new Error(`Invalid SHA-256 in manifest.json for ${asset.assetName}`);
    }
    if (!checksumFromTxt || !SHA256_HEX_RE.test(checksumFromTxt)) {
      throw new Error(`Missing or invalid SHA-256 in checksums.txt for ${asset.assetName}`);
    }
    if (checksumFromManifest !== checksumFromTxt) {
      throw new Error(
        `SHA-256 mismatch between manifest.json and checksums.txt for ${asset.assetName}`
      );
    }
    if (!options.forceUpdate && options.checkForUpdate && cachedIsRegularFile) {
      const existingMeta = readBinaryMeta(paths.metaPath);
      if (existingMeta?.sha256?.toLowerCase() === checksumFromManifest && existingMeta?.tag === (manifest.tag || tag)) {
        options.onProgress?.(`[pansou] \u5DF2\u662F\u6700\u65B0\u7248\u672C (${existingMeta.tag})`);
        return { binaryPath: paths.binaryPath, source: "cached", meta: existingMeta, paths };
      }
    }
    options.onProgress?.(`[pansou] \u6B63\u5728\u4E0B\u8F7D ${asset.assetName} \u5E76\u6821\u9A8C SHA-256...`);
    const archiveBytes = await fetchVerifiedGithubResource(`${baseUrl}/${asset.assetName}`, {
      fetchImpl: options.fetchImpl,
      maxBytes: MAX_PANSOU_ARCHIVE_BYTES,
      timeoutMs
    });
    const actualSha256 = createHash("sha256").update(archiveBytes).digest("hex").toLowerCase();
    if (actualSha256 !== checksumFromManifest) {
      throw new Error(
        `PanSou archive SHA-256 mismatch for ${asset.assetName}: expected ${checksumFromManifest}, got ${actualSha256}`
      );
    }
    mkdirSync2(paths.binDir, { recursive: true });
    mkdirSync2(paths.cacheDir, { recursive: true });
    const archiveTmpDir = mkdtempSync(join2(tmpdir(), "starfire-pansou-dl-"));
    const archivePath = join2(archiveTmpDir, asset.assetName);
    try {
      writeFileSync2(archivePath, archiveBytes);
      extractVerifiedArchive(archivePath, asset.archiveType, asset.binaryName, paths.binaryPath);
    } finally {
      rmSync(archiveTmpDir, { recursive: true, force: true });
    }
    const sanitizedDefaultPlugins = Array.isArray(manifest.defaultPlugins) ? manifest.defaultPlugins.filter(
      (x) => typeof x === "string" && PLUGIN_NAME_RE2.test(x.trim())
    ) : void 0;
    const meta = {
      schemaVersion: 1,
      tag: manifest.tag || tag,
      upstreamCommit: manifest.upstreamCommit,
      sha256: actualSha256,
      platform: asset.platform,
      arch: asset.arch,
      installedAt: (/* @__PURE__ */ new Date()).toISOString(),
      defaultPlugins: sanitizedDefaultPlugins && sanitizedDefaultPlugins.length > 0 ? sanitizedDefaultPlugins : void 0
    };
    writeBinaryMetaAtomic(paths.metaPath, meta);
    options.onProgress?.(`[pansou] \u5DF2\u5B89\u88C5\u81F3 ${paths.binaryPath} (${meta.tag})`);
    return { binaryPath: paths.binaryPath, source: "downloaded", meta, paths };
  })();
  downloadMutexByPath.set(inflightKey, job);
  try {
    return await job;
  } finally {
    if (downloadMutexByPath.get(inflightKey) === job) {
      downloadMutexByPath.delete(inflightKey);
    }
  }
}
function buildPanSouChildEnv(options) {
  const srcEnv = options.baseEnv ?? process.env;
  const childEnv = {};
  for (const key of SAFE_SYSTEM_ENV_KEYS) {
    const val = srcEnv[key];
    if (typeof val === "string" && val.length > 0) {
      childEnv[key] = val;
    }
  }
  const plugins = options.enabledPlugins && options.enabledPlugins.length > 0 ? options.enabledPlugins : DEFAULT_PANSOU_ENABLED_PLUGINS;
  childEnv.TZ = "Asia/Shanghai";
  childEnv.GIN_MODE = "release";
  childEnv.HOST = "127.0.0.1";
  childEnv.PORT = String(options.port);
  childEnv.PANSOU_HOST = "127.0.0.1";
  childEnv.PANSOU_PORT = String(options.port);
  childEnv.CACHE_ENABLED = "true";
  childEnv.CACHE_PATH = options.cacheDir;
  childEnv.ASYNC_PLUGIN_ENABLED = "true";
  childEnv.PLUGIN_TIMEOUT = "15";
  childEnv.ENABLED_PLUGINS = plugins.join(",");
  if (options.channels && options.channels.length > 0) {
    childEnv.CHANNELS = options.channels.join(",");
  }
  if (options.proxyUrl) {
    childEnv.PROXY = options.proxyUrl;
  }
  return childEnv;
}
function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral loopback port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}
function appendBounded(current, chunk, limit = MAX_OUTPUT_TAIL_CHARS) {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}
var ManagedPanSouRunner = class {
  defaultConfig;
  fetchImpl;
  startupTimeoutMs;
  onProgress;
  child = null;
  port = null;
  childReady = false;
  startInFlight = null;
  inFlightRequests = 0;
  idleTimer = null;
  stopping = null;
  stopEpoch = 0;
  lastStartupMs;
  lastBinaryMeta;
  constructor(options) {
    this.defaultConfig = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_PANSOU_STARTUP_TIMEOUT_MS;
    this.onProgress = options.onProgress;
  }
  resolveConfig(override) {
    return override ?? this.defaultConfig;
  }
  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
  scheduleIdleStop(idleTtlMs) {
    this.clearIdleTimer();
    if (idleTtlMs <= 0) return;
    if (this.inFlightRequests > 0) return;
    if (!this.child) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlightRequests === 0) {
        void this.stop();
      }
    }, idleTtlMs);
    this.idleTimer.unref();
  }
  isChildAlive() {
    return Boolean(
      this.childReady && this.child && this.child.exitCode === null && !this.child.killed && this.port !== null
    );
  }
  async ensureBinary(options) {
    const cfg = this.resolveConfig(options?.configOverride);
    const ensured = await ensurePanSouBinary({
      dataDir: cfg.dataDir,
      explicitBinaryPath: options?.forceUpdate || options?.checkForUpdate ? void 0 : cfg.pansouBinaryPath,
      releaseRepo: cfg.pansouReleaseRepo,
      releaseTag: options?.releaseTag ?? cfg.pansouReleaseTag,
      autoDownload: cfg.pansouAutoDownload,
      forceUpdate: options?.forceUpdate,
      checkForUpdate: options?.checkForUpdate,
      fetchImpl: this.fetchImpl,
      onProgress: this.onProgress
    });
    if (ensured.meta) {
      this.lastBinaryMeta = ensured.meta;
    }
    return ensured;
  }
  async ensureStarted(configOverride) {
    const cfg = this.resolveConfig(configOverride);
    if (this.stopping) {
      await this.stopping;
    }
    if (this.startInFlight) {
      return this.startInFlight;
    }
    if (this.isChildAlive()) {
      this.clearIdleTimer();
      return {
        baseUrl: `http://127.0.0.1:${this.port}`,
        port: this.port,
        startupMs: this.lastStartupMs ?? 0
      };
    }
    const startPromise = this.spawnAndWaitHealthy(cfg);
    this.startInFlight = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.startInFlight === startPromise) {
        this.startInFlight = null;
      }
    }
  }
  async spawnAndWaitHealthy(cfg) {
    const myEpoch = this.stopEpoch;
    const ensured = await this.ensureBinary({ configOverride: cfg });
    if (this.stopEpoch !== myEpoch) {
      throw new Error("Built-in PanSou startup aborted by stop()");
    }
    mkdirSync2(ensured.paths.cacheDir, { recursive: true });
    const plugins = cfg.pansouEnabledPlugins && cfg.pansouEnabledPlugins.length > 0 ? cfg.pansouEnabledPlugins : ensured.meta?.defaultPlugins && ensured.meta.defaultPlugins.length > 0 ? ensured.meta.defaultPlugins : DEFAULT_PANSOU_ENABLED_PLUGINS;
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const startMs = Date.now();
      const port = await allocateLoopbackPort();
      if (this.stopEpoch !== myEpoch) {
        throw new Error("Built-in PanSou startup aborted by stop()");
      }
      const childEnv = buildPanSouChildEnv({
        port,
        cacheDir: ensured.paths.cacheDir,
        enabledPlugins: plugins,
        channels: cfg.pansouChannels,
        proxyUrl: cfg.pansouProxy
      });
      const proc = spawn(ensured.binaryPath, [], {
        cwd: ensured.paths.cacheDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let outputTail = "";
      let spawnError;
      let exited = false;
      let exitCode = null;
      let exitSignal = null;
      proc.stdout?.on("data", (chunk) => {
        outputTail = appendBounded(outputTail, chunk.toString());
      });
      proc.stderr?.on("data", (chunk) => {
        outputTail = appendBounded(outputTail, chunk.toString());
      });
      proc.once("error", (err) => {
        spawnError = err;
      });
      proc.once("exit", (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        if (this.child === proc) {
          this.child = null;
          this.port = null;
          this.childReady = false;
          this.clearIdleTimer();
        }
      });
      this.child = proc;
      this.port = port;
      this.childReady = false;
      const healthUrl = `http://127.0.0.1:${port}/api/health`;
      const deadline = Date.now() + this.startupTimeoutMs;
      let ready = false;
      let lastHealthError = "";
      while (Date.now() < deadline) {
        if (spawnError) break;
        if (exited) break;
        try {
          const res = await fetch(healthUrl, {
            method: "GET",
            signal: AbortSignal.timeout(500)
          });
          if (res.ok) {
            ready = true;
            break;
          }
          lastHealthError = `HTTP ${res.status}`;
        } catch (err) {
          const e = err;
          lastHealthError = e.cause?.message || e.message || String(err);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (ready) {
        if (this.stopEpoch !== myEpoch) {
          await this.terminateProcess(proc);
          if (this.child === proc) {
            this.child = null;
            this.port = null;
            this.childReady = false;
          }
          throw new Error("Built-in PanSou startup aborted by stop()");
        }
        this.childReady = true;
        const startupMs = Date.now() - startMs;
        this.lastStartupMs = startupMs;
        return { baseUrl: `http://127.0.0.1:${port}`, port, startupMs };
      }
      await this.terminateProcess(proc);
      if (this.child === proc) {
        this.child = null;
        this.port = null;
      }
      const redactedTail = redactString(outputTail.trim());
      const bindConflict = /address already in use|EADDRINUSE/i.test(redactedTail);
      if (bindConflict && attempt < 3) {
        continue;
      }
      const reason = spawnError ? spawnError.message : exited ? `exited unexpectedly (code=${exitCode}, signal=${exitSignal})` : `health check timed out after ${this.startupTimeoutMs}ms${lastHealthError ? ` (last error: ${redactString(lastHealthError)})` : ""}`;
      lastError = new Error(
        redactString(
          `Built-in PanSou failed to start: ${reason}${redactedTail ? ` | output: ${redactedTail}` : ""}`
        )
      );
      break;
    }
    throw lastError ?? new Error("Built-in PanSou failed to start");
  }
  async terminateProcess(proc) {
    if (proc.exitCode !== null) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      proc.once("exit", done);
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {
          }
        }
      }, 2e3);
      killTimer.unref();
      const hardTimer = setTimeout(done, 3e3);
      hardTimer.unref();
    });
  }
  async stop() {
    this.stopEpoch += 1;
    this.clearIdleTimer();
    if (this.stopping) {
      return this.stopping;
    }
    const proc = this.child;
    this.child = null;
    this.port = null;
    this.childReady = false;
    if (!proc) return;
    const stopJob = this.terminateProcess(proc).finally(() => {
      if (this.stopping === stopJob) {
        this.stopping = null;
      }
    });
    this.stopping = stopJob;
    return stopJob;
  }
  async search(keywords, options = {}) {
    const primaryKeyword = keywords[0]?.trim();
    if (!primaryKeyword) return [];
    const cfg = this.resolveConfig(options.configOverride);
    const timeoutMs = options.timeoutMs ?? cfg.pansouTimeoutMs;
    const effectiveIdleTtlMs = options.oneshot ? 0 : cfg.pansouIdleTtlMs;
    this.inFlightRequests += 1;
    this.clearIdleTimer();
    try {
      const { baseUrl } = await this.ensureStarted(cfg);
      const endpoint = `${baseUrl}/api/search`;
      const body = {
        kw: primaryKeyword,
        res: "merge"
      };
      if (options.cloudTypes && options.cloudTypes.length > 0) {
        body.cloud_types = options.cloudTypes;
      }
      if (options.forceRefresh) {
        body.refresh = true;
      }
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        throw new Error(`Built-in PanSou API returned HTTP ${res.status}`);
      }
      const payload = await res.json();
      return parsePanSouResponse(payload, "pansou-managed");
    } finally {
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
      if (this.inFlightRequests === 0) {
        if (effectiveIdleTtlMs === 0) {
          await this.stop();
        } else {
          this.scheduleIdleStop(effectiveIdleTtlMs);
        }
      }
    }
  }
  async doctor(configOverride) {
    const cfg = this.resolveConfig(configOverride);
    const wasRunning = this.isChildAlive();
    const ensured = await this.ensureBinary({ configOverride: cfg });
    try {
      const started = await this.ensureStarted(cfg);
      const res = await fetch(`${started.baseUrl}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(5e3)
      });
      if (!res.ok) {
        throw new Error(`Health check returned HTTP ${res.status}`);
      }
      const health = await res.json();
      return {
        ok: true,
        binaryPath: ensured.binaryPath,
        binarySource: ensured.source,
        startupMs: started.startupMs,
        health,
        proxyConfigured: Boolean(cfg.pansouProxy),
        cacheDir: ensured.paths.cacheDir,
        meta: ensured.meta
      };
    } finally {
      if (!wasRunning) {
        if (this.inFlightRequests === 0) {
          await this.stop();
        } else {
          this.scheduleIdleStop(cfg.pansouIdleTtlMs);
        }
      }
    }
  }
  getStatus(configOverride) {
    const cfg = this.resolveConfig(configOverride);
    const paths = getPanSouPaths(cfg.dataDir);
    const custom = cfg.pansouBinaryPath?.trim();
    const binarySource = custom && existsSync2(custom) ? "custom" : existsSync2(paths.binaryPath) ? "cached" : "missing";
    const binaryPath = custom && binarySource === "custom" ? custom : paths.binaryPath;
    const meta = this.lastBinaryMeta ?? readBinaryMeta(paths.metaPath);
    return {
      binaryInstalled: binarySource !== "missing",
      binarySource,
      binaryPath,
      cacheDir: paths.cacheDir,
      running: this.isChildAlive(),
      pid: this.child?.pid ?? null,
      port: this.port,
      idleTtlMs: cfg.pansouIdleTtlMs,
      proxyConfigured: Boolean(cfg.pansouProxy),
      releaseRepo: cfg.pansouReleaseRepo,
      releaseTag: cfg.pansouReleaseTag,
      meta,
      lastStartupMs: this.lastStartupMs
    };
  }
};

// src/utils/http.ts
import http from "node:http";
import https from "node:https";
import { isIP as isIP2 } from "node:net";
import tls from "node:tls";
var DEFAULT_MAX_PROXY_RESPONSE_BYTES = 64 * 1024 * 1024;
function stripBrackets(hostname) {
  return hostname.replace(/^\[|\]$/g, "");
}
function isLoopbackHost(hostname) {
  const clean = stripBrackets(hostname).toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1" || clean.endsWith(".localhost");
}
function extractNoProxyHost(entry) {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(1, closeIdx) : stripBrackets(trimmed);
  }
  if ((trimmed.match(/:/g)?.length ?? 0) > 1) {
    return trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}
function shouldBypassProxy(hostname, noProxyRaw) {
  if (isLoopbackHost(hostname)) return true;
  if (!noProxyRaw) return false;
  const hostLower = stripBrackets(hostname).toLowerCase();
  const entries = noProxyRaw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    if (entry === "*") return true;
    const ruleHost = extractNoProxyHost(entry);
    if (!ruleHost) continue;
    const stripped = ruleHost.startsWith(".") ? ruleHost.slice(1) : ruleHost;
    if (hostLower === stripped || hostLower.endsWith(`.${stripped}`)) {
      return true;
    }
  }
  return false;
}
function resolveProxyUrl(targetUrl, env = process.env) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return void 0;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return void 0;
  }
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (shouldBypassProxy(parsed.hostname, noProxy)) {
    return void 0;
  }
  const rawProxy = parsed.protocol === "https:" ? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy : env.HTTP_PROXY ?? env.http_proxy;
  const trimmed = rawProxy?.trim();
  if (!trimmed) return void 0;
  try {
    const proxyParsed = new URL(trimmed);
    if (proxyParsed.protocol !== "http:" && proxyParsed.protocol !== "https:") {
      return void 0;
    }
    if (isCloudMetadataHost(proxyParsed.hostname)) {
      return void 0;
    }
    return proxyParsed.toString();
  } catch {
    return void 0;
  }
}
function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
function normalizeHeaders(headersInit) {
  const out = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      if (k !== void 0 && v !== void 0) {
        out[k] = v;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== void 0) {
      out[k] = String(v);
    }
  }
  return out;
}
function stripReservedHeaders(headers) {
  const cleaned = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "host" || lower === "proxy-authorization") continue;
    cleaned[k] = v;
  }
  return cleaned;
}
function collectIncomingMessage(res, maxBytes = DEFAULT_MAX_PROXY_RESPONSE_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLenRaw = res.headers["content-length"];
    const contentLen = typeof contentLenRaw === "string" ? Number(contentLenRaw) : NaN;
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      res.destroy();
      reject(new Error(`Proxied response Content-Length ${contentLen} exceeds limit ${maxBytes} bytes`));
      return;
    }
    const chunks = [];
    let totalBytes = 0;
    let failed = false;
    res.on("data", (chunk) => {
      if (failed) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        failed = true;
        chunks.length = 0;
        res.destroy();
        reject(new Error(`Proxied response exceeded limit ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => {
      if (failed) return;
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === void 0) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const status = res.statusCode ?? 502;
      const body = status === 204 || status === 304 ? null : Buffer.concat(chunks, totalBytes);
      resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers }));
    });
    res.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}
var DEFAULT_TRANSPORT_DEPS = {
  httpRequest: http.request,
  httpsRequest: https.request,
  tlsConnect: tls.connect,
  defaultTimeoutMs: 15e3
};
function performProxiedRequest(target, proxy, init = {}, deps = {}) {
  const transportDeps = { ...DEFAULT_TRANSPORT_DEPS, ...deps };
  const method = (init.method ?? "GET").toUpperCase();
  const headers = stripReservedHeaders(normalizeHeaders(init.headers));
  const bodyBuf = init.body === void 0 || init.body === null ? void 0 : typeof init.body === "string" ? Buffer.from(init.body, "utf8") : init.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init.body), "utf8");
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }
  const proxyHeaders = {};
  if (proxy.username || proxy.password) {
    const creds = Buffer.from(
      `${safeDecodeURIComponent(proxy.username)}:${safeDecodeURIComponent(proxy.password)}`
    ).toString("base64");
    proxyHeaders["Proxy-Authorization"] = `Basic ${creds}`;
  }
  const cleanProxyHost = stripBrackets(proxy.hostname);
  const cleanTargetHost = stripBrackets(target.hostname);
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const requestProxy = proxy.protocol === "https:" ? transportDeps.httpsRequest : transportDeps.httpRequest;
  return new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    let settled = false;
    const cleanups = [];
    const destroyables = /* @__PURE__ */ new Set();
    const cleanupAll = (err) => {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
        }
      }
      if (err) {
        for (const handle of destroyables) {
          try {
            handle.destroy(err);
          } catch {
          }
        }
      }
      destroyables.clear();
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanupAll(err ?? void 0);
      if (err) reject(err);
      else resolve(value);
    };
    const registerAbort = (onAbort) => {
      if (!signal) return;
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    };
    if (target.protocol === "http:") {
      const req = requestProxy(
        {
          host: cleanProxyHost,
          port: proxyPort,
          method,
          path: target.toString(),
          timeout: transportDeps.defaultTimeoutMs,
          headers: {
            Host: target.host,
            ...proxyHeaders,
            ...headers
          }
        },
        (res) => {
          collectIncomingMessage(res).then((resp) => finish(null, resp)).catch((e) => finish(e));
        }
      );
      destroyables.add(req);
      req.on("timeout", () => finish(new Error(`Proxied HTTP request timed out after ${transportDeps.defaultTimeoutMs}ms`)));
      req.on("error", (e) => finish(e));
      registerAbort(() => finish(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted")));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }
    const authority = `${target.hostname}:${targetPort}`;
    const connectReq = requestProxy({
      host: cleanProxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      timeout: transportDeps.defaultTimeoutMs,
      headers: {
        Host: authority,
        ...proxyHeaders
      }
    });
    destroyables.add(connectReq);
    connectReq.on(
      "timeout",
      () => finish(new Error(`HTTP proxy CONNECT to ${authority} timed out after ${transportDeps.defaultTimeoutMs}ms`))
    );
    connectReq.on("error", (e) => finish(e));
    registerAbort(() => finish(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted")));
    connectReq.on("connect", (connectRes, socket, head) => {
      if (settled || signal?.aborted) {
        socket.destroy();
        return;
      }
      destroyables.add(socket);
      socket.on("error", (e) => finish(e));
      if (connectRes.statusCode !== 200) {
        finish(new Error(`HTTP proxy CONNECT to ${authority} failed with status ${connectRes.statusCode}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsOptions = {
        socket,
        ...isIP2(cleanTargetHost) === 0 ? { servername: cleanTargetHost } : {}
      };
      const tlsSocket = transportDeps.tlsConnect(tlsOptions);
      destroyables.add(tlsSocket);
      tlsSocket.setTimeout(transportDeps.defaultTimeoutMs, () => {
        finish(new Error(`TLS handshake/request over proxy to ${authority} timed out`));
      });
      tlsSocket.on("error", (e) => finish(e));
      const req = transportDeps.httpsRequest(
        {
          host: cleanTargetHost,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          timeout: transportDeps.defaultTimeoutMs,
          headers: {
            Host: target.host,
            ...headers
          },
          createConnection: () => tlsSocket
        },
        (res) => {
          collectIncomingMessage(res).then((resp) => finish(null, resp)).catch((e) => finish(e));
        }
      );
      destroyables.add(req);
      req.on(
        "timeout",
        () => finish(new Error(`Proxied HTTPS request to ${authority} timed out after ${transportDeps.defaultTimeoutMs}ms`))
      );
      req.on("error", (e) => finish(e));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
    connectReq.end();
  });
}
function createProxyAwareFetch(env = process.env, fallbackFetch = fetch, proxyRequest = performProxiedRequest) {
  return async (input, init) => {
    const proxyStr = resolveProxyUrl(input, env);
    if (!proxyStr) {
      return fallbackFetch(input, init);
    }
    return proxyRequest(new URL(input), new URL(proxyStr), init);
  };
}

// src/cli/pansou.ts
var MAX_TIMEOUT_MS = 2147483647;
function printUsage() {
  process.stdout.write(
    [
      "Starfire PanSou On-Demand CLI (zero Docker required)",
      "",
      "Usage:",
      "  pansou-cli search <keyword...> [--json] [--cloud 115,baidu,magnet] [--limit 15] [--timeout 25000] [--refresh]",
      "  pansou-cli status [--json]",
      "  pansou-cli update [--force] [--tag <tag>] [--json]",
      "  pansou-cli doctor [--json]",
      ""
    ].join("\n")
  );
}
function parseFlags(rawArgs) {
  const out = {
    positional: [],
    json: false,
    force: false,
    refresh: false
  };
  const requireValue = (flag, idx) => {
    const val = rawArgs[idx + 1];
    if (val === void 0 || val.startsWith("--") || val.trim() === "") {
      throw new Error(`Missing or invalid value for ${flag}`);
    }
    return val.trim();
  };
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === "--json") {
      out.json = true;
    } else if (arg === "--force") {
      out.force = true;
    } else if (arg === "--refresh") {
      out.refresh = true;
    } else if (arg === "--cloud") {
      const val = requireValue("--cloud", i);
      const clouds = val.split(",").map((s) => s.trim()).filter(Boolean);
      if (clouds.length === 0) throw new Error("Invalid value for --cloud");
      out.cloud = clouds;
      i += 1;
    } else if (arg === "--limit") {
      const val = requireValue("--limit", i);
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --limit value "${val}": must be a positive integer`);
      }
      out.limit = n;
      i += 1;
    } else if (arg === "--timeout") {
      const val = requireValue("--timeout", i);
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid --timeout value "${val}": must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
      }
      out.timeout = n;
      i += 1;
    } else if (arg === "--tag") {
      const val = requireValue("--tag", i);
      if (!isValidReleaseTag(val)) {
        throw new Error(`Invalid --tag value "${val}"`);
      }
      out.tag = val;
      i += 1;
    } else if (arg === "--oneshot") {
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}
async function main() {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h") {
    printUsage();
    return;
  }
  const wantJsonFallback = rest.includes("--json");
  let flags;
  try {
    flags = parseFlags(rest);
  } catch (err) {
    const msg = redactString(err instanceof Error ? err.message : String(err));
    if (wantJsonFallback) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}
`);
    } else {
      process.stderr.write(`[pansou-cli] Error: ${msg}
`);
    }
    process.exit(1);
  }
  const config = loadConfig();
  const fetchImpl = createProxyAwareFetch();
  const runner = new ManagedPanSouRunner({
    config,
    fetchImpl,
    onProgress: (msg) => {
      process.stderr.write(`${redactString(msg)}
`);
    }
  });
  process.once("SIGINT", () => {
    void runner.stop().finally(() => process.exit(130));
  });
  process.once("SIGTERM", () => {
    void runner.stop().finally(() => process.exit(143));
  });
  try {
    if (subcmd === "status") {
      const status = redactUnknown(runner.getStatus());
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, mode: config.pansouMode, ...status }, null, 2)}
`);
      } else {
        process.stdout.write(
          [
            `PanSou Mode: ${config.pansouMode}`,
            `Binary Installed: ${status.binaryInstalled} (${status.binarySource})`,
            `Binary Path: ${status.binaryPath}`,
            `Cache Dir: ${status.cacheDir}`,
            `Release: ${status.releaseRepo}@${status.releaseTag}`,
            `Installed Tag: ${status.meta?.tag ?? "none"}`,
            `Proxy Configured: ${status.proxyConfigured}`,
            `Idle TTL: ${status.idleTtlMs}ms`,
            ""
          ].join("\n")
        );
      }
      return;
    }
    if (subcmd === "update") {
      const ensured = await runner.ensureBinary({
        forceUpdate: flags.force,
        checkForUpdate: true,
        releaseTag: flags.tag
      });
      const payload = redactUnknown({
        ok: true,
        source: ensured.source,
        binaryPath: ensured.binaryPath,
        meta: ensured.meta
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}
`);
      } else {
        process.stdout.write(
          `PanSou binary updated: ${payload.binaryPath} (tag=${payload.meta?.tag ?? "unknown"}, sha256=${payload.meta?.sha256?.slice(0, 12) ?? "n/a"})
`
        );
      }
      return;
    }
    if (subcmd === "doctor") {
      const report = redactUnknown(await runner.doctor());
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}
`);
      } else {
        process.stdout.write(
          [
            `PanSou Doctor: OK (${report.startupMs}ms startup)`,
            `Binary: ${report.binaryPath} (${report.binarySource})`,
            `Cache Dir: ${report.cacheDir}`,
            `Proxy Configured: ${report.proxyConfigured}`,
            `Health: ${JSON.stringify(report.health)}`,
            ""
          ].join("\n")
        );
      }
      return;
    }
    if (subcmd === "search") {
      const query = flags.positional.join(" ").trim();
      if (!query) {
        throw new Error('Usage: pansou-cli search "<keyword>" [--json] [--cloud 115,baidu,magnet] [--limit 15]');
      }
      const items = await runner.search([query], {
        cloudTypes: flags.cloud,
        forceRefresh: flags.refresh,
        timeoutMs: flags.timeout,
        oneshot: true
      });
      const limited = flags.limit ? items.slice(0, flags.limit) : items;
      const safeItems = redactUnknown(limited);
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, query, total: items.length, items: safeItems }, null, 2)}
`
        );
      } else {
        if (safeItems.length === 0) {
          process.stdout.write(`No results found for "${query}".
`);
          return;
        }
        process.stdout.write(`Found ${items.length} results for "${query}" (showing ${safeItems.length}):

`);
        safeItems.forEach((item, idx) => {
          const code = item.extractCode ? ` [code: ${item.extractCode}]` : "";
          process.stdout.write(`${idx + 1}. [${item.sourceType}] ${item.title}${code}
   ${item.url}
`);
        });
      }
      return;
    }
    throw new Error(`Unknown subcommand: ${subcmd}`);
  } catch (err) {
    const msg = redactString(err instanceof Error ? err.message : String(err));
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}
`);
    } else {
      process.stderr.write(`[pansou-cli] Error: ${msg}
`);
    }
    process.exitCode = 1;
  } finally {
    await runner.stop();
  }
}
main().catch((err) => {
  process.stderr.write(`[pansou-cli] Fatal: ${redactString(err instanceof Error ? err.message : String(err))}
`);
  process.exit(1);
});
