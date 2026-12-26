import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface AppConfig {
  dataDir?: string;
  pansouBaseUrl?: string;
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
  pansouBaseUrl?: string;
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
  const version = (env.BANGUMI_APP_VERSION || "1.1.0").trim();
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
      pansouBaseUrl: typeof raw.pansouBaseUrl === "string" ? raw.pansouBaseUrl.trim() || undefined : undefined,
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

  if ("pansouBaseUrl" in patch) {
    next.pansouBaseUrl = typeof patch.pansouBaseUrl === "string" ? patch.pansouBaseUrl.trim() || undefined : undefined;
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

  return {
    dataDir,
    pansouBaseUrl: env.PANSOU_BASE_URL?.trim() || fileCfg.pansouBaseUrl || undefined,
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
