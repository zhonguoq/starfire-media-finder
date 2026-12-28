import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCloudMetadataHost } from "./security/ssrf.js";
import type { ResourceSourceType } from "./types.js";

export type PanSouMode = "managed" | "remote" | "demo";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const RELEASE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;
const PLUGIN_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHANNEL_NAME_RE = /^[A-Za-z0-9_]{2,64}$/;
const VALID_SOURCE_TYPES = new Set<ResourceSourceType>([
  "pan115",
  "baidu",
  "magnet",
  "ed2k",
  "quark",
  "other"
]);

function sanitizeSourceFilter(raw: unknown): ResourceSourceType[] | undefined {
  const list =
    typeof raw === "string"
      ? raw.split(",").map((s) => s.trim().toLowerCase())
      : Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === "string").map((s) => s.trim().toLowerCase())
        : null;
  if (!list) return undefined;
  const filtered = Array.from(
    new Set(list.filter((s): s is ResourceSourceType => VALID_SOURCE_TYPES.has(s as ResourceSourceType)))
  );
  return filtered.length > 0 ? filtered : undefined;
}

function sanitizePanSouChannels(raw: unknown): string[] | undefined {
  const list =
    typeof raw === "string"
      ? raw.split(",").map((s) => s.trim())
      : Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === "string").map((s) => s.trim())
        : null;
  if (!list) return undefined;
  const filtered = Array.from(new Set(list.filter((s) => CHANNEL_NAME_RE.test(s)))).slice(0, 50);
  return filtered.length > 0 ? filtered : undefined;
}

export function isValidReleaseRepo(raw?: string): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!RELEASE_REPO_RE.test(trimmed)) return false;
  const parts = trimmed.split("/");
  return parts.length === 2 && parts.every((seg) => seg !== "." && seg !== ".." && !seg.includes(".."));
}

export function isValidReleaseTag(raw?: string): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!RELEASE_TAG_RE.test(trimmed)) return false;
  return trimmed !== "." && trimmed !== ".." && !trimmed.includes("..");
}

export function sanitizePanSouProxyUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) return undefined;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    if (!host || isCloudMetadataHost(host)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parsePanSouMode(raw?: unknown): PanSouMode | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "managed" || v === "remote" || v === "demo") return v;
  return undefined;
}

function sanitizeEnabledPlugins(raw: unknown): string[] | undefined {
  if (typeof raw === "string") {
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => PLUGIN_NAME_RE.test(s));
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter((s) => PLUGIN_NAME_RE.test(s));
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

export interface AppConfig {
  dataDir?: string;
  pansouMode: PanSouMode;
  pansouBaseUrl?: string;
  pansouBinaryPath?: string;
  pansouReleaseRepo: string;
  pansouReleaseTag: string;
  pansouIdleTtlMs: number;
  pansouEnabledPlugins?: string[];
  pansouChannels?: string[];
  pansouProxy?: string;
  pansouAutoDownload: boolean;
  defaultSourceFilter?: ResourceSourceType[];
  enableDirectMagnetProviders: boolean;
  customSearchProviders: string[];
  bangumiUserAgent: string;
  enableNicheProvider: boolean;
  nicheProviderUrl?: string;
  pan115DefaultCid: string;
  pan115RootConfigured: boolean;
  pan115DefaultFolderLabel?: string;
  pan115DefaultRemoteAccess: "local" | "tunnel";
  baiduDefaultTargetPath: string;
  metadataCacheTtlMs: number;
  httpTimeoutMs: number;
  pansouTimeoutMs: number;
  keychainServiceName: string;
}

export interface RuntimeFileConfig {
  pansouMode?: PanSouMode;
  pansouBaseUrl?: string;
  pansouBinaryPath?: string;
  pansouReleaseRepo?: string;
  pansouReleaseTag?: string;
  pansouIdleTtlMs?: number;
  pansouEnabledPlugins?: string[];
  pansouChannels?: string[];
  pansouProxy?: string;
  defaultSourceFilter?: ResourceSourceType[];
  enableDirectMagnetProviders?: boolean;
  customSearchProviders?: string[];
  enableNicheProvider?: boolean;
  nicheProviderUrl?: string;
  pan115DefaultCid?: string;
  pan115RootConfigured?: boolean;
  pan115DefaultFolderLabel?: string;
  pan115DefaultRemoteAccess?: "local" | "tunnel";
  baiduDefaultTargetPath?: string;
  httpTimeoutMs?: number;
  pansouTimeoutMs?: number;
}

export function buildBangumiUserAgent(env: NodeJS.ProcessEnv = process.env): string {
  const devId = (env.BANGUMI_DEV_ID || "starfire-dev").trim();
  const appName = (env.BANGUMI_APP_NAME || "starfire-media-finder").trim();
  const version = (env.BANGUMI_APP_VERSION || "1.3.0").trim();
  const appUrl = (
    env.BANGUMI_APP_URL || "https://github.com/starfire-dev/media-seacher-starfire"
  ).trim();
  return `${devId}/${appName}/${version} (${appUrl})`;
}

/**
 * Reads optional non-secret runtime preferences from `<dataDir>/config.json`.
 * Secret keys are never read from this file (secrets must live in OS Keychain).
 */
export function readRuntimeFileConfig(dataDir?: string): RuntimeFileConfig {
  if (!dataDir) return {};
  const filePath = join(dataDir, "config.json");
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return {
      pansouMode: parsePanSouMode(raw.pansouMode),
      pansouBaseUrl: typeof raw.pansouBaseUrl === "string" ? raw.pansouBaseUrl.trim() || undefined : undefined,
      pansouBinaryPath:
        typeof raw.pansouBinaryPath === "string" ? raw.pansouBinaryPath.trim() || undefined : undefined,
      pansouReleaseRepo:
        typeof raw.pansouReleaseRepo === "string" && isValidReleaseRepo(raw.pansouReleaseRepo)
          ? raw.pansouReleaseRepo.trim()
          : undefined,
      pansouReleaseTag:
        typeof raw.pansouReleaseTag === "string" && isValidReleaseTag(raw.pansouReleaseTag)
          ? raw.pansouReleaseTag.trim()
          : undefined,
      pansouIdleTtlMs:
        typeof raw.pansouIdleTtlMs === "number" &&
        Number.isFinite(raw.pansouIdleTtlMs) &&
        raw.pansouIdleTtlMs >= 0
          ? raw.pansouIdleTtlMs
          : undefined,
      pansouEnabledPlugins: sanitizeEnabledPlugins(raw.pansouEnabledPlugins),
      pansouChannels: sanitizePanSouChannels(raw.pansouChannels),
      pansouProxy: typeof raw.pansouProxy === "string" ? sanitizePanSouProxyUrl(raw.pansouProxy) : undefined,
      defaultSourceFilter: sanitizeSourceFilter(raw.defaultSourceFilter),
      enableDirectMagnetProviders:
        typeof raw.enableDirectMagnetProviders === "boolean"
          ? raw.enableDirectMagnetProviders
          : undefined,
      customSearchProviders: Array.isArray(raw.customSearchProviders)
        ? raw.customSearchProviders
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean)
        : undefined,
      enableNicheProvider: typeof raw.enableNicheProvider === "boolean" ? raw.enableNicheProvider : undefined,
      nicheProviderUrl:
        typeof raw.nicheProviderUrl === "string" ? raw.nicheProviderUrl.trim() || undefined : undefined,
      pan115DefaultCid:
        typeof raw.pan115DefaultCid === "string" && /^\d+$/.test(raw.pan115DefaultCid.trim())
          ? raw.pan115DefaultCid.trim()
          : undefined,
      pan115RootConfigured:
        typeof raw.pan115RootConfigured === "boolean" ? raw.pan115RootConfigured : undefined,
      pan115DefaultFolderLabel:
        typeof raw.pan115DefaultFolderLabel === "string"
          ? raw.pan115DefaultFolderLabel.trim().slice(0, 120) || undefined
          : undefined,
      pan115DefaultRemoteAccess:
        raw.pan115DefaultRemoteAccess === "tunnel" || raw.pan115DefaultRemoteAccess === "local"
          ? raw.pan115DefaultRemoteAccess
          : undefined,
      baiduDefaultTargetPath:
        typeof raw.baiduDefaultTargetPath === "string"
          ? raw.baiduDefaultTargetPath.trim() || undefined
          : undefined,
      httpTimeoutMs:
        typeof raw.httpTimeoutMs === "number" && Number.isFinite(raw.httpTimeoutMs) && raw.httpTimeoutMs > 0
          ? raw.httpTimeoutMs
          : undefined,
      pansouTimeoutMs:
        typeof raw.pansouTimeoutMs === "number" && Number.isFinite(raw.pansouTimeoutMs) && raw.pansouTimeoutMs > 0
          ? raw.pansouTimeoutMs
          : undefined
    };
  } catch {
    return {};
  }
}

/**
 * Atomically updates strictly allowlisted non-secret runtime preferences in `<dataDir>/config.json`.
 * Never persists API keys, cookies, or OAuth tokens.
 */
export function updateRuntimeFileConfig(
  dataDir: string,
  patch: Partial<RuntimeFileConfig>
): RuntimeFileConfig {
  if (patch.pan115DefaultCid !== undefined && !/^\d+$/.test(patch.pan115DefaultCid.trim())) {
    throw new Error(`Invalid pan115DefaultCid: must contain digits only (got "${patch.pan115DefaultCid}")`);
  }

  const existing = readRuntimeFileConfig(dataDir);
  const next: RuntimeFileConfig = { ...existing };

  if ("pansouMode" in patch) {
    next.pansouMode = parsePanSouMode(patch.pansouMode);
  }
  if ("pansouBaseUrl" in patch) {
    next.pansouBaseUrl = typeof patch.pansouBaseUrl === "string" ? patch.pansouBaseUrl.trim() || undefined : undefined;
  }
  if ("pansouBinaryPath" in patch) {
    next.pansouBinaryPath =
      typeof patch.pansouBinaryPath === "string" ? patch.pansouBinaryPath.trim() || undefined : undefined;
  }
  if ("pansouReleaseRepo" in patch) {
    if (patch.pansouReleaseRepo === undefined) {
      next.pansouReleaseRepo = undefined;
    } else if (isValidReleaseRepo(patch.pansouReleaseRepo)) {
      next.pansouReleaseRepo = patch.pansouReleaseRepo.trim();
    } else {
      throw new Error(`Invalid pansouReleaseRepo: expected owner/repo (got "${patch.pansouReleaseRepo}")`);
    }
  }
  if ("pansouReleaseTag" in patch) {
    if (patch.pansouReleaseTag === undefined) {
      next.pansouReleaseTag = undefined;
    } else if (isValidReleaseTag(patch.pansouReleaseTag)) {
      next.pansouReleaseTag = patch.pansouReleaseTag.trim();
    } else {
      throw new Error(`Invalid pansouReleaseTag: "${patch.pansouReleaseTag}"`);
    }
  }
  if ("pansouIdleTtlMs" in patch) {
    if (
      typeof patch.pansouIdleTtlMs === "number" &&
      Number.isFinite(patch.pansouIdleTtlMs) &&
      patch.pansouIdleTtlMs >= 0
    ) {
      next.pansouIdleTtlMs = patch.pansouIdleTtlMs;
    } else if (patch.pansouIdleTtlMs === undefined) {
      next.pansouIdleTtlMs = undefined;
    }
  }
  if ("pansouEnabledPlugins" in patch) {
    next.pansouEnabledPlugins =
      patch.pansouEnabledPlugins === undefined ? undefined : sanitizeEnabledPlugins(patch.pansouEnabledPlugins);
  }
  if ("pansouChannels" in patch) {
    next.pansouChannels =
      patch.pansouChannels === undefined ? undefined : sanitizePanSouChannels(patch.pansouChannels);
  }
  if ("defaultSourceFilter" in patch) {
    next.defaultSourceFilter =
      patch.defaultSourceFilter === undefined ? undefined : sanitizeSourceFilter(patch.defaultSourceFilter);
  }
  if ("enableDirectMagnetProviders" in patch) {
    next.enableDirectMagnetProviders =
      typeof patch.enableDirectMagnetProviders === "boolean"
        ? patch.enableDirectMagnetProviders
        : undefined;
  }
  if ("pansouProxy" in patch) {
    if (patch.pansouProxy === undefined || patch.pansouProxy.trim() === "") {
      next.pansouProxy = undefined;
    } else {
      const cleanProxy = sanitizePanSouProxyUrl(patch.pansouProxy);
      if (!cleanProxy) {
        throw new Error("Invalid pansouProxy: must use http/https/socks5/socks5h and not target metadata hosts");
      }
      next.pansouProxy = cleanProxy;
    }
  }
  if ("customSearchProviders" in patch && Array.isArray(patch.customSearchProviders)) {
    next.customSearchProviders = patch.customSearchProviders.map((s) => s.trim()).filter(Boolean);
  }
  if ("enableNicheProvider" in patch && typeof patch.enableNicheProvider === "boolean") {
    next.enableNicheProvider = patch.enableNicheProvider;
  }
  if ("nicheProviderUrl" in patch) {
    next.nicheProviderUrl = typeof patch.nicheProviderUrl === "string" ? patch.nicheProviderUrl.trim() || undefined : undefined;
  }
  if ("pan115DefaultCid" in patch && typeof patch.pan115DefaultCid === "string") {
    next.pan115DefaultCid = patch.pan115DefaultCid.trim();
  }
  if ("pan115RootConfigured" in patch && typeof patch.pan115RootConfigured === "boolean") {
    next.pan115RootConfigured = patch.pan115RootConfigured;
  }
  if ("pan115DefaultFolderLabel" in patch) {
    next.pan115DefaultFolderLabel =
      typeof patch.pan115DefaultFolderLabel === "string"
        ? patch.pan115DefaultFolderLabel.trim().slice(0, 120) || undefined
        : undefined;
  }
  if (
    "pan115DefaultRemoteAccess" in patch &&
    (patch.pan115DefaultRemoteAccess === "local" || patch.pan115DefaultRemoteAccess === "tunnel")
  ) {
    next.pan115DefaultRemoteAccess = patch.pan115DefaultRemoteAccess;
  }
  if ("baiduDefaultTargetPath" in patch && typeof patch.baiduDefaultTargetPath === "string") {
    next.baiduDefaultTargetPath = patch.baiduDefaultTargetPath.trim() || undefined;
  }
  if (
    "httpTimeoutMs" in patch &&
    typeof patch.httpTimeoutMs === "number" &&
    Number.isFinite(patch.httpTimeoutMs) &&
    patch.httpTimeoutMs > 0
  ) {
    next.httpTimeoutMs = patch.httpTimeoutMs;
  }
  if (
    "pansouTimeoutMs" in patch &&
    typeof patch.pansouTimeoutMs === "number" &&
    Number.isFinite(patch.pansouTimeoutMs) &&
    patch.pansouTimeoutMs > 0
  ) {
    next.pansouTimeoutMs = patch.pansouTimeoutMs;
  }

  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, "config.json");
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
  return next;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = env.STARFIRE_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim() || undefined;
  const fileCfg = readRuntimeFileConfig(dataDir);

  const envCustomProviders = (env.CUSTOM_SEARCH_PROVIDERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const customSearchProviders =
    envCustomProviders.length > 0 ? envCustomProviders : (fileCfg.customSearchProviders ?? []);

  const envHttpTimeout = env.STARFIRE_HTTP_TIMEOUT_MS ? Number(env.STARFIRE_HTTP_TIMEOUT_MS) : undefined;
  const envPansouTimeout = env.STARFIRE_PANSOU_TIMEOUT_MS ? Number(env.STARFIRE_PANSOU_TIMEOUT_MS) : undefined;

  const envRemote = env.STARFIRE_PAN115_REMOTE_ACCESS?.trim().toLowerCase();
  const pan115DefaultRemoteAccess: "local" | "tunnel" =
    envRemote === "tunnel" || envRemote === "local"
      ? envRemote
      : (fileCfg.pan115DefaultRemoteAccess ?? "local");

  const envDefaultCid = env.PAN115_DEFAULT_CID?.trim();
  const envCidValid = Boolean(envDefaultCid && /^\d+$/.test(envDefaultCid));
  const pan115DefaultCid = envCidValid ? envDefaultCid! : (fileCfg.pan115DefaultCid ?? "0");
  const pan115RootConfigured = envCidValid || fileCfg.pan115RootConfigured === true;
  const envOverridesFileCid =
    envCidValid && fileCfg.pan115DefaultCid !== undefined && envDefaultCid !== fileCfg.pan115DefaultCid;
  const pan115DefaultFolderLabel = envOverridesFileCid
    ? pan115DefaultCid === "0"
      ? "/"
      : undefined
    : fileCfg.pan115DefaultFolderLabel || (pan115DefaultCid === "0" ? "/" : undefined);

  const pansouBaseUrl = env.PANSOU_BASE_URL?.trim() || fileCfg.pansouBaseUrl || undefined;
  const explicitMode = parsePanSouMode(env.STARFIRE_PANSOU_MODE) ?? fileCfg.pansouMode;
  const pansouMode: PanSouMode =
    explicitMode ?? (pansouBaseUrl || customSearchProviders.length > 0 ? "remote" : "managed");

  const envReleaseRepo = env.STARFIRE_PANSOU_RELEASE_REPO?.trim();
  const pansouReleaseRepo =
    envReleaseRepo && isValidReleaseRepo(envReleaseRepo)
      ? envReleaseRepo
      : (fileCfg.pansouReleaseRepo ?? "zhonguoq/starfire-media-finder");

  const envReleaseTag = env.STARFIRE_PANSOU_RELEASE_TAG?.trim();
  const pansouReleaseTag =
    envReleaseTag && isValidReleaseTag(envReleaseTag)
      ? envReleaseTag
      : (fileCfg.pansouReleaseTag ?? "pansou-bin-latest");

  const rawEnvIdleTtl = env.STARFIRE_PANSOU_IDLE_TTL_MS?.trim();
  const envIdleTtl = rawEnvIdleTtl !== undefined && rawEnvIdleTtl !== "" ? Number(rawEnvIdleTtl) : undefined;
  const pansouIdleTtlMs =
    envIdleTtl !== undefined && Number.isFinite(envIdleTtl) && envIdleTtl >= 0
      ? envIdleTtl
      : (fileCfg.pansouIdleTtlMs ?? 90_000);

  const pansouEnabledPlugins =
    sanitizeEnabledPlugins(env.STARFIRE_PANSOU_ENABLED_PLUGINS) ?? fileCfg.pansouEnabledPlugins;

  const pansouChannels =
    sanitizePanSouChannels(env.STARFIRE_PANSOU_CHANNELS) ?? fileCfg.pansouChannels;

  const defaultSourceFilter =
    sanitizeSourceFilter(env.STARFIRE_DEFAULT_SOURCES) ?? fileCfg.defaultSourceFilter;

  const enableDirectMagnetProviders =
    env.STARFIRE_ENABLE_DIRECT_MAGNET_PROVIDERS !== undefined
      ? env.STARFIRE_ENABLE_DIRECT_MAGNET_PROVIDERS.trim().toLowerCase() !== "false"
      : (fileCfg.enableDirectMagnetProviders ?? true);

  const pansouProxy =
    sanitizePanSouProxyUrl(env.STARFIRE_PANSOU_PROXY) ??
    fileCfg.pansouProxy ??
    sanitizePanSouProxyUrl(
      env.ALL_PROXY ??
        env.all_proxy ??
        env.HTTPS_PROXY ??
        env.https_proxy ??
        env.HTTP_PROXY ??
        env.http_proxy
    );

  const pansouAutoDownload =
    env.STARFIRE_PANSOU_AUTO_DOWNLOAD !== undefined
      ? env.STARFIRE_PANSOU_AUTO_DOWNLOAD.trim().toLowerCase() !== "false"
      : true;

  return {
    dataDir,
    pansouMode,
    pansouBaseUrl,
    pansouBinaryPath: env.STARFIRE_PANSOU_BIN?.trim() || fileCfg.pansouBinaryPath || undefined,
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
    enableNicheProvider:
      env.STARFIRE_ENABLE_NICHE_PROVIDER !== undefined
        ? env.STARFIRE_ENABLE_NICHE_PROVIDER === "true"
        : Boolean(fileCfg.enableNicheProvider),
    nicheProviderUrl: env.STARFIRE_NICHE_PROVIDER_URL?.trim() || fileCfg.nicheProviderUrl || undefined,
    pan115DefaultCid,
    pan115RootConfigured,
    pan115DefaultFolderLabel,
    pan115DefaultRemoteAccess,
    baiduDefaultTargetPath:
      env.BAIDU_DEFAULT_TARGET_PATH?.trim() || fileCfg.baiduDefaultTargetPath || "/StarfireDownloads",
    metadataCacheTtlMs: Number(env.STARFIRE_CACHE_TTL_MS || 15 * 60 * 1000),
    httpTimeoutMs:
      envHttpTimeout && Number.isFinite(envHttpTimeout) && envHttpTimeout > 0
        ? envHttpTimeout
        : (fileCfg.httpTimeoutMs ?? 10_000),
    pansouTimeoutMs:
      envPansouTimeout && Number.isFinite(envPansouTimeout) && envPansouTimeout > 0
        ? envPansouTimeout
        : (fileCfg.pansouTimeoutMs ?? 25_000),
    keychainServiceName: env.STARFIRE_KEYCHAIN_SERVICE?.trim() || "starfire-media-finder"
  };
}
