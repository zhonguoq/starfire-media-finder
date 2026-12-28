import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isValidReleaseRepo, isValidReleaseTag, type AppConfig } from "../config.js";
import type { FetchLike } from "../metadata/tmdb.js";
import { redactString } from "../security/redactor.js";
import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { RawProviderItem } from "../types.js";
import {
  parsePanSouResponse,
  selectPanSouKeywords,
  type SearchProvider,
  type SearchProviderContext
} from "./pansou.js";

export const DEFAULT_PANSOU_RELEASE_REPO = "zhonguoq/starfire-media-finder";
export const DEFAULT_PANSOU_RELEASE_TAG = "pansou-bin-latest";
export const DEFAULT_PANSOU_IDLE_TTL_MS = 90_000;
export const DEFAULT_PANSOU_STARTUP_TIMEOUT_MS = 8_000;
export const MAX_PANSOU_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_DOWNLOAD_REDIRECTS = 5;

export const ALLOWED_GITHUB_DOWNLOAD_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com"
];

export const DEFAULT_PANSOU_ENABLED_PLUGINS = [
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

const SAFE_SYSTEM_ENV_KEYS = [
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

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const PLUGIN_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_OUTPUT_TAIL_CHARS = 4096;

export interface PanSouPlatformAsset {
  key: string;
  platform: NodeJS.Platform;
  arch: string;
  assetName: string;
  archiveType: "tar.gz" | "zip";
  binaryName: "pansou" | "pansou.exe";
}

export interface PanSouManifestAsset {
  filename: string;
  sha256: string;
  size?: number;
}

export interface PanSouReleaseManifest {
  schemaVersion: number;
  tag: string;
  upstreamRepo?: string;
  upstreamCommit?: string;
  builtAt?: string;
  defaultPlugins?: string[];
  assets: Record<string, PanSouManifestAsset>;
}

export interface PanSouBinaryMeta {
  schemaVersion: number;
  tag: string;
  upstreamCommit?: string;
  sha256: string;
  platform: string;
  arch: string;
  installedAt: string;
  defaultPlugins?: string[];
}

export interface PanSouPaths {
  rootDir: string;
  binDir: string;
  binaryPath: string;
  metaPath: string;
  cacheDir: string;
}

export interface EnsurePanSouBinaryOptions {
  dataDir?: string;
  explicitBinaryPath?: string;
  releaseRepo?: string;
  releaseTag?: string;
  autoDownload?: boolean;
  forceUpdate?: boolean;
  checkForUpdate?: boolean;
  fetchImpl?: FetchLike;
  platform?: NodeJS.Platform;
  arch?: string;
  timeoutMs?: number;
  onProgress?: (msg: string) => void;
}

export interface EnsuredPanSouBinary {
  binaryPath: string;
  source: "custom" | "cached" | "downloaded";
  meta?: PanSouBinaryMeta;
  paths: PanSouPaths;
}

export function resolvePanSouPlatformAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): PanSouPlatformAsset {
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

export function getPanSouPaths(
  dataDir?: string,
  platform: NodeJS.Platform = process.platform
): PanSouPaths {
  const rootDir = dataDir?.trim() || join(homedir(), ".starfire-media-finder");
  const binDir = join(rootDir, "bin");
  const binaryName = platform === "win32" ? "pansou.exe" : "pansou";
  return {
    rootDir,
    binDir,
    binaryPath: join(binDir, binaryName),
    metaPath: join(binDir, "pansou-meta.json"),
    cacheDir: join(rootDir, "pansou-cache")
  };
}

function readBinaryMeta(metaPath: string): PanSouBinaryMeta | undefined {
  if (!existsSync(metaPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<PanSouBinaryMeta>;
    if (!raw || typeof raw !== "object" || typeof raw.tag !== "string" || typeof raw.sha256 !== "string") {
      return undefined;
    }
    return raw as PanSouBinaryMeta;
  } catch {
    return undefined;
  }
}

function writeBinaryMetaAtomic(metaPath: string, meta: PanSouBinaryMeta): void {
  const tmp = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    renameSync(tmp, metaPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function parseChecksumsTxt(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const filename = match[2]!.replace(/^\.\//, "");
    const existing = out.get(filename);
    if (existing && existing !== hash) {
      throw new Error(`Conflicting duplicate checksum entries in checksums.txt for ${filename}`);
    }
    out.set(filename, hash);
  }
  return out;
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLenHeader = res.headers.get("content-length");
  if (contentLenHeader) {
    const parsedLen = Number(contentLenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`PanSou download rejected: Content-Length ${parsedLen} exceeds limit ${maxBytes} bytes`);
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

export async function fetchVerifiedGithubResource(
  initialUrl: string,
  options: {
    fetchImpl?: FetchLike;
    maxBytes?: number;
    timeoutMs?: number;
    maxRedirects?: number;
  } = {}
): Promise<Buffer> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_PANSOU_ARCHIVE_BYTES;
  const timeoutMs = options.timeoutMs ?? 60_000;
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
      await res.body?.cancel().catch(() => {});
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
      await res.body?.cancel().catch(() => {});
      throw new Error(`PanSou download failed: HTTP ${res.status} for ${currentUrl}`);
    }

    return await readResponseBytesWithLimit(res, maxBytes);
  }

  throw new Error(`PanSou download exceeded max redirects (${maxRedirects})`);
}

function validateArchiveEntryName(entryRaw: string, expectedBinaryName: string): void {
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

export function extractVerifiedArchive(
  archivePath: string,
  archiveType: "tar.gz" | "zip",
  expectedBinaryName: string,
  destBinaryPath: string
): void {
  const listArgs = archiveType === "tar.gz" ? ["-tzf", archivePath] : ["-tf", archivePath];
  const listing = execFileSync("tar", listArgs, { encoding: "utf8" });
  const entries = listing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error("PanSou archive is empty");
  }
  for (const entry of entries) {
    validateArchiveEntryName(entry, expectedBinaryName);
  }
  if (entries.length > 1) {
    throw new Error(`PanSou archive contains multiple entries (${entries.length}); expected 1 binary`);
  }

  const stageDir = mkdtempSync(join(tmpdir(), "starfire-pansou-extract-"));
  const tmpDest = `${destBinaryPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    const extractArgs =
      archiveType === "tar.gz"
        ? ["-xzf", archivePath, "-C", stageDir]
        : ["-xf", archivePath, "-C", stageDir];
    execFileSync("tar", extractArgs);

    const extractedPath = join(stageDir, expectedBinaryName);
    if (!existsSync(extractedPath)) {
      throw new Error(`Extracted archive missing expected binary "${expectedBinaryName}"`);
    }
    const lst = lstatSync(extractedPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Extracted entry "${expectedBinaryName}" is not a regular file`);
    }

    chmodSync(extractedPath, 0o755);
    // Copy into tmpDest on same filesystem as destBinaryPath so renameSync is atomic without buffering in RAM
    copyFileSync(extractedPath, tmpDest);
    chmodSync(tmpDest, 0o755);
    renameSync(tmpDest, destBinaryPath);
  } catch (err) {
    rmSync(tmpDest, { force: true });
    throw err;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

const downloadMutexByPath = new Map<string, Promise<EnsuredPanSouBinary>>();

export async function ensurePanSouBinary(
  options: EnsurePanSouBinaryOptions = {}
): Promise<EnsuredPanSouBinary> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const paths = getPanSouPaths(options.dataDir, platform);

  if (options.explicitBinaryPath?.trim()) {
    const explicit = options.explicitBinaryPath.trim();
    if (!existsSync(explicit)) {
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
    if (!existsSync(paths.binaryPath)) return false;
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
      "PanSou 二进制尚未下载且已禁用自动下载（STARFIRE_PANSOU_AUTO_DOWNLOAD=false）。请运行 pansou-cli update 或配置 PANSOU_BASE_URL / STARFIRE_PANSOU_BIN。"
    );
  }

  const modeKey = options.forceUpdate ? "force" : options.checkForUpdate ? "check" : "normal";
  const inflightKey = `${paths.binaryPath}|${repo}|${tag}|${platform}-${arch}|${modeKey}`;
  const existingFlight = downloadMutexByPath.get(inflightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const job = (async (): Promise<EnsuredPanSouBinary> => {
    const asset = resolvePanSouPlatformAsset(platform, arch);
    const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;
    const timeoutMs = options.timeoutMs ?? 60_000;

    options.onProgress?.(`[pansou] 正在从 ${repo}@${tag} 获取 ${asset.key} 版本清单...`);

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

    const manifest = JSON.parse(manifestBuf.toString("utf8")) as PanSouReleaseManifest;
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
        options.onProgress?.(`[pansou] 已是最新版本 (${existingMeta.tag})`);
        return { binaryPath: paths.binaryPath, source: "cached", meta: existingMeta, paths };
      }
    }

    options.onProgress?.(`[pansou] 正在下载 ${asset.assetName} 并校验 SHA-256...`);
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

    mkdirSync(paths.binDir, { recursive: true });
    mkdirSync(paths.cacheDir, { recursive: true });

    const archiveTmpDir = mkdtempSync(join(tmpdir(), "starfire-pansou-dl-"));
    const archivePath = join(archiveTmpDir, asset.assetName);
    try {
      writeFileSync(archivePath, archiveBytes);
      extractVerifiedArchive(archivePath, asset.archiveType, asset.binaryName, paths.binaryPath);
    } finally {
      rmSync(archiveTmpDir, { recursive: true, force: true });
    }

    const sanitizedDefaultPlugins = Array.isArray(manifest.defaultPlugins)
      ? manifest.defaultPlugins.filter(
          (x): x is string => typeof x === "string" && PLUGIN_NAME_RE.test(x.trim())
        )
      : undefined;

    const meta: PanSouBinaryMeta = {
      schemaVersion: 1,
      tag: manifest.tag || tag,
      upstreamCommit: manifest.upstreamCommit,
      sha256: actualSha256,
      platform: asset.platform,
      arch: asset.arch,
      installedAt: new Date().toISOString(),
      defaultPlugins: sanitizedDefaultPlugins && sanitizedDefaultPlugins.length > 0 ? sanitizedDefaultPlugins : undefined
    };
    writeBinaryMetaAtomic(paths.metaPath, meta);
    options.onProgress?.(`[pansou] 已安装至 ${paths.binaryPath} (${meta.tag})`);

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

export function buildPanSouChildEnv(options: {
  port: number;
  cacheDir: string;
  enabledPlugins?: string[];
  channels?: string[];
  proxyUrl?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const srcEnv = options.baseEnv ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {};

  for (const key of SAFE_SYSTEM_ENV_KEYS) {
    const val = srcEnv[key];
    if (typeof val === "string" && val.length > 0) {
      childEnv[key] = val;
    }
  }

  const plugins =
    options.enabledPlugins && options.enabledPlugins.length > 0
      ? options.enabledPlugins
      : DEFAULT_PANSOU_ENABLED_PLUGINS;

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

export function allocateLoopbackPort(): Promise<number> {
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

function appendBounded(current: string, chunk: string, limit = MAX_OUTPUT_TAIL_CHARS): string {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export interface ManagedPanSouRunnerOptions {
  config: AppConfig;
  fetchImpl?: FetchLike;
  startupTimeoutMs?: number;
  onProgress?: (msg: string) => void;
}

export interface ManagedPanSouSearchOptions {
  cloudTypes?: string[];
  forceRefresh?: boolean;
  timeoutMs?: number;
  oneshot?: boolean;
  configOverride?: AppConfig;
}

export interface ManagedPanSouStatusSnapshot {
  binaryInstalled: boolean;
  binarySource: "custom" | "cached" | "missing";
  binaryPath: string;
  cacheDir: string;
  running: boolean;
  pid: number | null;
  port: number | null;
  idleTtlMs: number;
  proxyConfigured: boolean;
  releaseRepo: string;
  releaseTag: string;
  meta?: PanSouBinaryMeta;
  lastStartupMs?: number;
}

export class ManagedPanSouRunner {
  private readonly defaultConfig: AppConfig;
  private readonly fetchImpl: FetchLike;
  private readonly startupTimeoutMs: number;
  private readonly onProgress?: (msg: string) => void;

  private child: ChildProcess | null = null;
  private port: number | null = null;
  private childReady = false;
  private startInFlight: Promise<{ baseUrl: string; port: number; startupMs: number }> | null = null;
  private inFlightRequests = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping: Promise<void> | null = null;
  private stopEpoch = 0;
  private lastStartupMs?: number;
  private lastBinaryMeta?: PanSouBinaryMeta;

  constructor(options: ManagedPanSouRunnerOptions) {
    this.defaultConfig = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_PANSOU_STARTUP_TIMEOUT_MS;
    this.onProgress = options.onProgress;
  }

  private resolveConfig(override?: AppConfig): AppConfig {
    return override ?? this.defaultConfig;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleStop(idleTtlMs: number): void {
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

  private isChildAlive(): boolean {
    return Boolean(
      this.childReady &&
        this.child &&
        this.child.exitCode === null &&
        !this.child.killed &&
        this.port !== null
    );
  }

  async ensureBinary(options?: {
    configOverride?: AppConfig;
    forceUpdate?: boolean;
    checkForUpdate?: boolean;
    releaseTag?: string;
  }): Promise<EnsuredPanSouBinary> {
    const cfg = this.resolveConfig(options?.configOverride);
    const ensured = await ensurePanSouBinary({
      dataDir: cfg.dataDir,
      explicitBinaryPath: options?.forceUpdate || options?.checkForUpdate ? undefined : cfg.pansouBinaryPath,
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

  async ensureStarted(configOverride?: AppConfig): Promise<{ baseUrl: string; port: number; startupMs: number }> {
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
        port: this.port!,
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

  private async spawnAndWaitHealthy(
    cfg: AppConfig
  ): Promise<{ baseUrl: string; port: number; startupMs: number }> {
    const myEpoch = this.stopEpoch;
    const ensured = await this.ensureBinary({ configOverride: cfg });
    if (this.stopEpoch !== myEpoch) {
      throw new Error("Built-in PanSou startup aborted by stop()");
    }
    mkdirSync(ensured.paths.cacheDir, { recursive: true });

    const plugins =
      cfg.pansouEnabledPlugins && cfg.pansouEnabledPlugins.length > 0
        ? cfg.pansouEnabledPlugins
        : (ensured.meta?.defaultPlugins && ensured.meta.defaultPlugins.length > 0
            ? ensured.meta.defaultPlugins
            : DEFAULT_PANSOU_ENABLED_PLUGINS);

    let lastError: Error | undefined;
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
      let spawnError: Error | undefined;
      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;

      proc.stdout?.on("data", (chunk: Buffer | string) => {
        outputTail = appendBounded(outputTail, chunk.toString());
      });
      proc.stderr?.on("data", (chunk: Buffer | string) => {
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
          const e = err as Error & { cause?: { message?: string } };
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

      // Clean up failed child attempt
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

      const reason = spawnError
        ? spawnError.message
        : exited
          ? `exited unexpectedly (code=${exitCode}, signal=${exitSignal})`
          : `health check timed out after ${this.startupTimeoutMs}ms${lastHealthError ? ` (last error: ${redactString(lastHealthError)})` : ""}`;
      lastError = new Error(
        redactString(
          `Built-in PanSou failed to start: ${reason}${redactedTail ? ` | output: ${redactedTail}` : ""}`
        )
      );
      break;
    }

    throw lastError ?? new Error("Built-in PanSou failed to start");
  }

  private async terminateProcess(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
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
            // ignore
          }
        }
      }, 2_000);
      killTimer.unref();

      const hardTimer = setTimeout(done, 3_000);
      hardTimer.unref();
    });
  }

  async stop(): Promise<void> {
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

  async search(
    keywords: string[],
    options: ManagedPanSouSearchOptions = {}
  ): Promise<RawProviderItem[]> {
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
      const body: Record<string, unknown> = {
        kw: primaryKeyword,
        res: "merge"
      };
      if (options.cloudTypes && options.cloudTypes.length > 0) {
        body.cloud_types = options.cloudTypes;
      }
      if (options.forceRefresh) {
        body.refresh = true;
      }

      // Direct loopback fetch bypassing HTTP/HTTPS proxy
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

      const payload = (await res.json()) as Parameters<typeof parsePanSouResponse>[0];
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

  async doctor(configOverride?: AppConfig): Promise<{
    ok: boolean;
    binaryPath: string;
    binarySource: "custom" | "cached" | "downloaded";
    startupMs: number;
    health: unknown;
    proxyConfigured: boolean;
    cacheDir: string;
    meta?: PanSouBinaryMeta;
  }> {
    const cfg = this.resolveConfig(configOverride);
    const wasRunning = this.isChildAlive();
    const ensured = await this.ensureBinary({ configOverride: cfg });
    try {
      const started = await this.ensureStarted(cfg);
      const res = await fetch(`${started.baseUrl}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(5_000)
      });
      if (!res.ok) {
        throw new Error(`Health check returned HTTP ${res.status}`);
      }
      const health = (await res.json()) as unknown;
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

  getStatus(configOverride?: AppConfig): ManagedPanSouStatusSnapshot {
    const cfg = this.resolveConfig(configOverride);
    const paths = getPanSouPaths(cfg.dataDir);
    const custom = cfg.pansouBinaryPath?.trim();
    const binarySource: "custom" | "cached" | "missing" =
      custom && existsSync(custom)
        ? "custom"
        : existsSync(paths.binaryPath)
          ? "cached"
          : "missing";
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
}

export class ManagedPanSouProvider implements SearchProvider {
  public readonly name = "pansou-managed";
  private readonly runner: ManagedPanSouRunner;
  private readonly timeoutMs?: number;
  private readonly configOverride?: AppConfig;

  constructor(
    runner: ManagedPanSouRunner,
    options: { timeoutMs?: number; configOverride?: AppConfig } = {}
  ) {
    this.runner = runner;
    this.timeoutMs = options.timeoutMs;
    this.configOverride = options.configOverride;
  }

  async search(keywords: string[], context?: SearchProviderContext): Promise<RawProviderItem[]> {
    const targetKeywords = selectPanSouKeywords(keywords);
    if (targetKeywords.length === 0) return [];

    const runOne = (kw: string) =>
      this.runner.search([kw], {
        timeoutMs: this.timeoutMs,
        configOverride: this.configOverride,
        cloudTypes: context?.cloudTypes,
        forceRefresh: context?.forceRefresh
      });

    if (targetKeywords.length === 1) {
      return runOne(targetKeywords[0]!);
    }

    const settled = await Promise.allSettled(targetKeywords.map((kw) => runOne(kw)));
    const items: RawProviderItem[] = [];
    let firstError: unknown;
    let successCount = 0;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        successCount += 1;
        items.push(...s.value);
      } else if (!firstError) {
        firstError = s.reason;
      }
    }
    if (successCount === 0 && firstError) {
      throw firstError;
    }
    return items;
  }
}
