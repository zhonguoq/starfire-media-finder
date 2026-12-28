#!/usr/bin/env node
import { createRequire as __starfireCreateRequire } from 'node:module';
const require = __starfireCreateRequire(import.meta.url);

// src/cli/secrets.ts
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

// src/config.ts
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// src/security/ssrf.ts
import { isIP } from "node:net";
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

// src/security/keychain.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var KNOWN_SECRET_KEYS = [
  "TMDB_API_KEY",
  "TMDB_BEARER_TOKEN",
  "BGM_PAT",
  "PAN115_COOKIE",
  "PAN115_ACCESS_TOKEN",
  "PAN115_REFRESH_TOKEN",
  "PAN115_CLIENT_ID",
  "BAIDU_BDUSS",
  "BAIDU_STOKEN"
];
var OsKeychainSecretStore = class {
  serviceName;
  platform;
  env;
  allowEnvFallback;
  exec;
  constructor(options = {}) {
    this.serviceName = options.serviceName ?? "starfire-media-finder";
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.exec = options.exec ?? (async (file, args) => {
      const res = await execFileAsync(file, args, { timeout: 5e3 });
      return { stdout: res.stdout, stderr: res.stderr };
    });
  }
  async readFromOsKeychain(key) {
    try {
      if (this.platform === "darwin") {
        const { stdout } = await this.exec("security", [
          "find-generic-password",
          "-s",
          this.serviceName,
          "-a",
          key,
          "-w"
        ]);
        const value = stdout.trim();
        return value.length > 0 ? value : void 0;
      }
      if (this.platform === "linux") {
        const { stdout } = await this.exec("secret-tool", [
          "lookup",
          "service",
          this.serviceName,
          "account",
          key
        ]);
        const value = stdout.trim();
        return value.length > 0 ? value : void 0;
      }
      return void 0;
    } catch {
      return void 0;
    }
  }
  async getSecret(key) {
    const keychainVal = await this.readFromOsKeychain(key);
    if (keychainVal) {
      return keychainVal;
    }
    if (this.allowEnvFallback) {
      const envVal = this.env[key]?.trim();
      if (envVal) return envVal;
    }
    return void 0;
  }
  async setSecret(key, value) {
    if (!value || value.trim().length === 0) {
      throw new Error(`Refusing to store empty secret for key ${key}`);
    }
    if (this.platform === "darwin") {
      await this.exec("security", [
        "add-generic-password",
        "-U",
        "-s",
        this.serviceName,
        "-a",
        key,
        "-w",
        value
      ]);
      return;
    }
    if (this.platform === "linux") {
      throw new Error(
        `On Linux, store "${key}" using: printf '%s' '<VALUE>' | secret-tool store --label="Starfire ${key}" service "${this.serviceName}" account "${key}"`
      );
    }
    throw new Error(`Unsupported OS keychain platform "${this.platform}" for direct write.`);
  }
  async deleteSecret(key) {
    try {
      if (this.platform === "darwin") {
        await this.exec("security", [
          "delete-generic-password",
          "-s",
          this.serviceName,
          "-a",
          key
        ]);
        return true;
      }
      if (this.platform === "linux") {
        await this.exec("secret-tool", ["clear", "service", this.serviceName, "account", key]);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  async getStatus() {
    const result = {};
    for (const key of KNOWN_SECRET_KEYS) {
      const fromKeychain = await this.readFromOsKeychain(key);
      if (fromKeychain) {
        result[key] = { configured: true, source: "keychain" };
        continue;
      }
      if (this.allowEnvFallback && this.env[key]?.trim()) {
        result[key] = { configured: true, source: "env" };
        continue;
      }
      result[key] = { configured: false, source: "none" };
    }
    return result;
  }
};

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
function redactString(input2) {
  let output2 = input2;
  for (const rule of REDACTION_RULES) {
    output2 = output2.replace(rule.pattern, rule.replacement);
  }
  return output2;
}

// src/cli/secrets.ts
function isKnownSecretKey(key) {
  return KNOWN_SECRET_KEYS.includes(key);
}
function printUsage() {
  const invoked = process.argv[1] ?? "scripts/secrets-cli.mjs";
  output.write(
    [
      "Starfire Media Finder \u2014 OS Keychain Secret Manager",
      "",
      "Usage:",
      `  node ${invoked} status                Show configured keys (never prints secret values)`,
      `  node ${invoked} set <KEY>             Interactively save a secret into OS Keychain`,
      `  node ${invoked} delete <KEY>          Remove a secret from OS Keychain`,
      "",
      `Supported keys: ${KNOWN_SECRET_KEYS.join(", ")}`,
      ""
    ].join("\n")
  );
}
async function main() {
  const [, , cmd, keyArg] = process.argv;
  const config = loadConfig();
  const store = new OsKeychainSecretStore({ serviceName: config.keychainServiceName });
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }
  if (cmd === "status") {
    const status = await store.getStatus();
    output.write(`Keychain Service: ${config.keychainServiceName}
`);
    for (const [k, info] of Object.entries(status)) {
      const badge = info.configured ? `CONFIGURED (${info.source})` : "NOT SET";
      output.write(`  - ${k}: ${badge}
`);
    }
    return;
  }
  if (!keyArg || !isKnownSecretKey(keyArg)) {
    output.write(`Invalid or missing secret key. Allowed keys: ${KNOWN_SECRET_KEYS.join(", ")}
`);
    process.exit(1);
  }
  if (cmd === "delete") {
    const removed = await store.deleteSecret(keyArg);
    output.write(removed ? `Deleted ${keyArg} from OS Keychain.
` : `Key ${keyArg} was not found.
`);
    return;
  }
  if (cmd === "set") {
    const rl = createInterface({ input, output });
    try {
      const val = (await rl.question(`Enter secret value for ${keyArg} (stored in OS Keychain, never logged): `)).trim();
      if (!val) {
        output.write("Aborted: empty value.\n");
        process.exit(1);
      }
      await store.setSecret(keyArg, val);
      output.write(`Saved ${keyArg} securely to OS Keychain service "${config.keychainServiceName}".
`);
    } finally {
      rl.close();
    }
    return;
  }
  printUsage();
  process.exit(1);
}
main().catch((err) => {
  process.stderr.write(`Error: ${redactString(err.message)}
`);
  process.exit(1);
});
