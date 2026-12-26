import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface AppConfig {
  dataDir?: string;
  pansouBaseUrl?: string;
  customSearchProviders: string[];
  bangumiUserAgent: string;
  enableNicheProvider: boolean;
  nicheProviderUrl?: string;
  pan115DefaultCid: string;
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
  baiduDefaultTargetPath?: string;
  httpTimeoutMs?: number;
  pansouTimeoutMs?: number;
}

export function buildBangumiUserAgent(env: NodeJS.ProcessEnv = process.env): string {
  const devId = (env.BANGUMI_DEV_ID || "starfire-dev").trim();
  const appName = (env.BANGUMI_APP_NAME || "starfire-media-finder").trim();
  const version = (env.BANGUMI_APP_VERSION || "1.0.0").trim();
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
      pan115DefaultCid: typeof raw.pan115DefaultCid === "string" ? raw.pan115DefaultCid.trim() || undefined : undefined,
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
    pan115DefaultCid: env.PAN115_DEFAULT_CID?.trim() || fileCfg.pan115DefaultCid || "0",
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
