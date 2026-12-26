import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renderSVG } from "uqr";
import type { FetchLike } from "../metadata/tmdb.js";
import type { SecretKey, SecretStore } from "../security/keychain.js";
import { redactString } from "../security/redactor.js";
import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type {
  Pan115QrLoginApp,
  Pan115QrLoginMode,
  Pan115QrRemoteAccess,
  Pan115QrSessionStatus,
  Pan115QrStatusSnapshot
} from "../types.js";

export const PAN115_QR_APPS: ReadonlyArray<{
  id: Pan115QrLoginApp;
  label: string;
  hint: string;
}> = [
  { id: "alipaymini", label: "支付宝小程序", hint: "推荐 · 不挤占手机/桌面主端" },
  { id: "wechatmini", label: "微信小程序", hint: "轻量端 · 不挤占主端" },
  { id: "tv", label: "TV 端", hint: "电视客户端通道" },
  { id: "qandroid", label: "安卓轻端", hint: "移动副端通道" },
  { id: "web", label: "网页端", hint: "会顶掉已登录的 115 网页端" }
];

const ALLOWED_QR_APPS = new Set<string>(PAN115_QR_APPS.map((a) => a.id));

const DEFAULT_QR_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_TUNNEL_READY_TIMEOUT_MS = 15_000;

const SAFE_115_QR_URL_RE = /^https:\/\/115\.com\/scan\/[A-Za-z0-9_-]+$/i;
const SAFE_115_UID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const HTTPS_TOKEN_RE = /https:\/\/[^\s"'`<>|)\]]+/gi;
const TRYCLOUDFLARE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/i;
const LHR_LIFE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.app)?\.lhr\.life$/i;
const RESERVED_TUNNEL_SUBDOMAINS = new Set([
  "api",
  "login",
  "www",
  "dash",
  "update",
  "argotunnel",
  "admin",
  "docs",
  "status"
]);

export interface TunnelHandle {
  publicOrigin: string;
  provider?: "cloudflared" | "localhost.run" | string;
  stop: () => Promise<void>;
}

export type TunnelStarter = (localBaseUrl: string, timeoutMs: number) => Promise<TunnelHandle>;

export interface Pan115QrAuthManagerOptions {
  secretStore: SecretStore;
  fetchImpl?: FetchLike;
  qrApiBaseUrl?: string;
  passportApiBaseUrl?: string;
  sessionTtlMs?: number;
  postSuccessLingerMs?: number;
  pollIntervalMs?: number;
  upstreamTimeoutMs?: number;
  pollTimeoutMs?: number;
  cancelCloseDelayMs?: number;
  tunnelReadyTimeoutMs?: number;
  openBrowserImpl?: (url: string) => Promise<boolean>;
  startTunnelImpl?: TunnelStarter;
}

export interface StartPan115QrLoginOptions {
  mode?: Pan115QrLoginMode;
  app?: Pan115QrLoginApp;
  remoteAccess?: Pan115QrRemoteAccess;
  clientId?: string;
  openBrowser?: boolean;
}

interface QrTokenBundle {
  uid: string;
  time: number;
  sign: string;
  qrContent: string;
  qrSvg: string;
  codeVerifier?: string;
}

interface QrTokenApiResponse {
  state?: number | boolean;
  code?: number;
  message?: string;
  error?: string;
  data?: {
    uid?: string;
    time?: number;
    sign?: string;
    qrcode?: string;
  };
}

interface QrStatusApiResponse {
  state?: number | boolean;
  code?: number;
  message?: string;
  data?: {
    status?: number;
    msg?: string;
    version?: string;
  };
}

interface QrCookieLoginResponse {
  state?: number | boolean;
  code?: number;
  errno?: number;
  message?: string;
  error?: string;
  data?: {
    user_id?: string | number;
    user_name?: string;
    cookie?: {
      UID?: string;
      CID?: string;
      SEID?: string;
      KID?: string;
    };
  };
}

interface OpenApiTokenResponse {
  state?: number | boolean;
  code?: number;
  message?: string;
  error?: string;
  data?: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function createRequestSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function maskAccountLabel(userName?: string, userId?: string | number): string {
  if (userName && userName.trim().length > 0) {
    const clean = userName.trim();
    if (clean.length <= 2) return `${clean[0]}*`;
    return `${clean.slice(0, 2)}***${clean.slice(-1)}`;
  }
  if (userId !== undefined && String(userId).trim().length > 0) {
    const raw = String(userId).trim();
    if (raw.length <= 4) return `${raw.slice(0, 1)}***`;
    return `ID:${raw.slice(0, 3)}***${raw.slice(-2)}`;
  }
  return "115 账号已授权";
}

function normalizeApp(app?: string): Pan115QrLoginApp {
  if (app && ALLOWED_QR_APPS.has(app)) {
    return app as Pan115QrLoginApp;
  }
  return "alipaymini";
}

function normalizeQrContent(rawQr: string | undefined, uid: string): string {
  const candidate = rawQr?.trim();
  if (candidate && SAFE_115_QR_URL_RE.test(candidate)) {
    return candidate;
  }
  const cleanUid = uid.trim();
  if (!SAFE_115_UID_RE.test(cleanUid)) {
    throw new Error("115 二维码接口返回了非法 uid 格式");
  }
  return `https://115.com/scan/dg-${cleanUid}`;
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function parseSetCookieHeader(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const matches = raw.matchAll(/\b(UID|CID|SEID|KID)=([^;,\s]+)/g);
  for (const m of matches) {
    const key = m[1];
    const val = m[2];
    if (key && val) out[key] = val;
  }
  return out;
}

export function buildCanonical115Cookie(
  cookieObj?: { UID?: string; CID?: string; SEID?: string; KID?: string },
  setCookieHeader?: string | null
): string | undefined {
  const fromHeader = setCookieHeader ? parseSetCookieHeader(setCookieHeader) : {};
  const uid = cookieObj?.UID?.trim() || fromHeader.UID?.trim();
  const cid = cookieObj?.CID?.trim() || fromHeader.CID?.trim();
  const seid = cookieObj?.SEID?.trim() || fromHeader.SEID?.trim();
  const kid = cookieObj?.KID?.trim() || fromHeader.KID?.trim();

  if (!uid || !cid || !seid) {
    return undefined;
  }

  const parts = [`UID=${uid}`, `CID=${cid}`, `SEID=${seid}`];
  if (kid) {
    parts.push(`KID=${kid}`);
  }
  return parts.join("; ");
}

function defaultOpenBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const platform = process.platform;
    let cmd: string;
    let args: string[];
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "linux") {
      cmd = "xdg-open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      resolve(false);
      return;
    }

    execFile(cmd, args, { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

export function findCloudflaredBinary(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.CLOUDFLARED_BIN?.trim();
  if (fromEnv) return fromEnv;
  const candidates = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "cloudflared";
}

export function assertLoopbackTunnelTarget(localBaseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(localBaseUrl.trim());
  } catch {
    throw new Error(`Invalid local tunnel target URL: ${localBaseUrl}`);
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !parsed.port ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`Tunnel target must be http://127.0.0.1:<port>/; got ${localBaseUrl}`);
  }
  return parsed;
}

export function validatePublicTunnelOrigin(rawUrl: string): { origin: string; host: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid public tunnel URL: ${rawUrl}`);
  }

  const host = parsed.hostname.toLowerCase();
  const firstLabel = host.split(".")[0] ?? "";
  const allowedDomain = TRYCLOUDFLARE_HOST_RE.test(host) || LHR_LIFE_HOST_RE.test(host);

  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !allowedDomain ||
    RESERVED_TUNNEL_SUBDOMAINS.has(firstLabel)
  ) {
    throw new Error(`Refusing unexpected tunnel origin: ${rawUrl}`);
  }

  return {
    origin: parsed.origin.toLowerCase(),
    host: parsed.host.toLowerCase()
  };
}

function createManagedChildStopper(child: ChildProcess): () => Promise<void> {
  let stopPromise: Promise<void> | null = null;

  const syncExitKill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };
  process.on("exit", syncExitKill);
  child.once("exit", () => {
    process.off("exit", syncExitKill);
  });

  return () => {
    if (stopPromise) return stopPromise;
    stopPromise = new Promise<void>((resStop) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        process.off("exit", syncExitKill);
        resStop();
        return;
      }
      const forceKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000);
      forceKill.unref();

      const fallbackDone = setTimeout(() => {
        process.off("exit", syncExitKill);
        resStop();
      }, 2600);
      fallbackDone.unref();

      child.once("exit", () => {
        clearTimeout(forceKill);
        clearTimeout(fallbackDone);
        process.off("exit", syncExitKill);
        resStop();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(forceKill);
        clearTimeout(fallbackDone);
        process.off("exit", syncExitKill);
        resStop();
      }
    });
    return stopPromise;
  };
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

function extractValidTunnelUrl(text: string): { origin: string; host: string } | null {
  const clean = text.replace(ANSI_ESCAPE_RE, " ");
  for (const match of clean.matchAll(HTTPS_TOKEN_RE)) {
    const rawCandidate = match[0]?.replace(/[.,;:!?]+$/, "");
    if (!rawCandidate) continue;
    try {
      return validatePublicTunnelOrigin(rawCandidate);
    } catch {
      // Ignore infrastructure/log URLs such as https://api.trycloudflare.com/tunnel or https://admin.localhost.run/
    }
  }
  return null;
}

export async function startCloudflareQuickTunnel(
  localBaseUrl: string,
  timeoutMs = DEFAULT_TUNNEL_READY_TIMEOUT_MS
): Promise<TunnelHandle> {
  const safeTarget = assertLoopbackTunnelTarget(localBaseUrl);
  return new Promise<TunnelHandle>((resolve, reject) => {
    const bin = findCloudflaredBinary();
    const child = spawn(
      bin,
      ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", safeTarget.origin],
      {
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

    const stop = createManagedChildStopper(child);
    let settled = false;
    let logTail = "";

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      void stop();
      reject(new Error(message));
    };

    const readyTimer = setTimeout(() => {
      fail(
        `启动 Cloudflare 临时公网隧道超时（${Math.round(timeoutMs / 1000)}s）。`
      );
    }, timeoutMs);
    readyTimer.unref();

    const inspectChunk = (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const searchWindow = `${logTail.slice(-256)}${text}`;
      logTail = `${logTail}${text}`.slice(-2500);
      const valid = extractValidTunnelUrl(searchWindow);
      if (valid) {
        settled = true;
        clearTimeout(readyTimer);
        resolve({
          publicOrigin: valid.origin,
          provider: "cloudflared",
          stop
        });
      }
    };

    child.stdout?.on("data", inspectChunk);
    child.stderr?.on("data", inspectChunk);

    child.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        fail("未检测到 cloudflared（可运行 `brew install cloudflared` 安装）");
      } else {
        fail(`启动 cloudflared 失败：${redactString(err.message)}`);
      }
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        const snippet = redactString(logTail.trim().split(/\r?\n/).slice(-3).join(" | "));
        fail(
          `cloudflared 隧道在就绪前退出（code=${code ?? "null"}, signal=${signal ?? "none"}）${snippet ? `：${snippet}` : ""}`
        );
      }
    });
  });
}

export async function startLocalhostRunTunnel(
  localBaseUrl: string,
  timeoutMs = DEFAULT_TUNNEL_READY_TIMEOUT_MS
): Promise<TunnelHandle> {
  const safeTarget = assertLoopbackTunnelTarget(localBaseUrl);
  return new Promise<TunnelHandle>((resolve, reject) => {
    const sshBin = process.env.STARFIRE_SSH_BIN?.trim() || "ssh";
    const child = spawn(
      sshBin,
      [
        "-T",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ExitOnForwardFailure=yes",
        "-R",
        `80:127.0.0.1:${safeTarget.port}`,
        "nokey@localhost.run"
      ],
      {
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    const stop = createManagedChildStopper(child);
    let settled = false;
    let logTail = "";

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      void stop();
      reject(new Error(message));
    };

    const readyTimer = setTimeout(() => {
      fail(`启动 localhost.run SSH 临时隧道超时（${Math.round(timeoutMs / 1000)}s）。`);
    }, timeoutMs);
    readyTimer.unref();

    const inspectChunk = (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const searchWindow = `${logTail.slice(-256)}${text}`;
      logTail = `${logTail}${text}`.slice(-2500);
      const valid = extractValidTunnelUrl(searchWindow);
      if (valid) {
        settled = true;
        clearTimeout(readyTimer);
        resolve({
          publicOrigin: valid.origin,
          provider: "localhost.run",
          stop
        });
      }
    };

    child.stdout?.on("data", inspectChunk);
    child.stderr?.on("data", inspectChunk);

    child.once("error", (err) => {
      fail(`启动 ssh (localhost.run) 临时隧道失败：${redactString(err.message)}`);
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        const snippet = redactString(logTail.trim().split(/\r?\n/).slice(-3).join(" | "));
        fail(
          `localhost.run SSH 隧道在就绪前退出（code=${code ?? "null"}, signal=${signal ?? "none"}）${snippet ? `：${snippet}` : ""}`
        );
      }
    });
  });
}

export async function startEphemeralHttpsTunnel(
  localBaseUrl: string,
  timeoutMs = DEFAULT_TUNNEL_READY_TIMEOUT_MS
): Promise<TunnelHandle> {
  const errors: string[] = [];
  try {
    return await startCloudflareQuickTunnel(localBaseUrl, timeoutMs);
  } catch (err) {
    errors.push(`cloudflared: ${(err as Error).message}`);
  }
  try {
    return await startLocalhostRunTunnel(localBaseUrl, timeoutMs);
  } catch (err) {
    errors.push(`localhost.run: ${(err as Error).message}`);
  }
  throw new Error(
    `无法建立手机远程 HTTPS 临时隧道（已尝试 Cloudflare 与 localhost.run）：${redactString(errors.join("；"))}`
  );
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function renderPan115QrLoginHtml(params: {
  sessionToken: string;
  initialMode: Pan115QrLoginMode;
  initialApp: Pan115QrLoginApp;
  remoteAccess?: Pan115QrRemoteAccess;
  initialStatus: Pan115QrSessionStatus;
  initialMessage: string;
  initialQrSvg: string;
  initialQrContent?: string;
  hasClientId: boolean;
  expiresAtIso: string;
}): string {
  const remoteAccess: Pan115QrRemoteAccess = params.remoteAccess ?? "local";

  const appButtons = PAN115_QR_APPS.map((item) => {
    const active = item.id === params.initialApp ? " active" : "";
    return `<button type="button" class="chip${active}" data-app="${escapeHtml(item.id)}" title="${escapeHtml(item.hint)}">${escapeHtml(item.label)}</button>`;
  }).join("");

  const modeBadge =
    params.initialMode === "openapi"
      ? "官方 Open API PKCE 模式"
      : remoteAccess === "tunnel"
        ? "手机远程安全通道 · 免 AppID 扫码"
        : "免 AppID 快捷扫码模式（支持 115 转存 + 离线下载）";

  const securityCopy =
    remoteAccess === "tunnel"
      ? `🔒 安全说明：本页通过一次性临时 HTTPS 隧道访问（有效期至 <span id="expiresAt">${escapeHtml(params.expiresAtIso)}</span>），仅展示短期二维码，<strong>绝不通过隧道传输任何 115 凭证</strong>。手机确认后，你的电脑本地进程直接将凭证写入 macOS 钥匙串并立即销毁本隧道。`
      : `🔒 安全说明：本页面仅监听本机 <code>127.0.0.1</code>（会话有效期至 <span id="expiresAt">${escapeHtml(params.expiresAtIso)}</span>），扫码凭证由本机 MCP 进程直接存入系统钥匙串（macOS Keychain），<strong>绝不回传浏览器、日志或大模型上下文</strong>。`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Starfire · 115 网盘安全扫码登录</title>
  <style>
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --surface-soft: #1e293b;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    html, body {
      width: 100%;
      max-width: 100%;
      overflow-x: hidden;
    }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
      background: radial-gradient(circle at top, #172554 0%, var(--bg) 55%);
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: min(460px, 100%);
      min-width: 0;
      background: rgba(17, 24, 39, 0.94);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 24px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
    }
    .brand {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .brand-title {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: 0.2px;
    }
    .mode-pill {
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.14);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.35);
      overflow-wrap: anywhere;
      max-width: 100%;
    }
    .subtitle {
      margin: 0 0 14px;
      font-size: 13px;
      color: var(--muted);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .qr-shell {
      background: #ffffff;
      border-radius: 14px;
      padding: 16px;
      width: 240px;
      max-width: 100%;
      aspect-ratio: 1 / 1;
      margin: 0 auto 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      overflow: hidden;
    }
    .qr-shell svg, .qr-png {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: contain;
    }
    .qr-hint {
      text-align: center;
      font-size: 11px;
      color: var(--muted);
      margin: 0 0 14px;
      line-height: 1.45;
    }
    .qr-overlay {
      position: absolute;
      inset: 0;
      background: rgba(15, 23, 42, 0.92);
      color: #f8fafc;
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 16px;
      gap: 8px;
    }
    .qr-overlay.show { display: flex; }
    .qr-overlay .big-icon { font-size: 36px; }
    .mobile-box {
      background: rgba(14, 165, 233, 0.08);
      border: 1px solid rgba(56, 189, 248, 0.3);
      border-radius: 12px;
      padding: 12px;
      margin-bottom: 14px;
    }
    .mobile-box-title {
      font-size: 12px;
      font-weight: 600;
      color: #bae6fd;
      margin-bottom: 8px;
    }
    .mobile-actions {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mobile-actions > .btn {
      flex: none;
      width: 100%;
    }
    .status-box {
      border-radius: 12px;
      padding: 12px 14px;
      background: var(--surface-soft);
      border: 1px solid var(--border);
      display: flex;
      align-items: flex-start;
      gap: 10px;
      margin-bottom: 14px;
      min-width: 0;
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-top: 5px;
      flex-shrink: 0;
      background: var(--accent);
    }
    .dot.scanned { background: var(--warn); }
    .dot.authorized { background: var(--ok); }
    .dot.expired, .dot.canceled, .dot.error { background: var(--err); }
    .status-title { font-size: 14px; font-weight: 600; margin-bottom: 2px; }
    .status-msg { font-size: 12px; color: var(--muted); line-height: 1.45; overflow-wrap: anywhere; }
    .section-label {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 14px;
    }
    .chip {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: #cbd5e1;
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    .chip.active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.16);
      color: #e0f2fe;
      font-weight: 600;
    }
    .chip:disabled { opacity: 0.5; cursor: not-allowed; }
    .actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .actions > .btn {
      flex: 1 1 130px;
    }
    .btn {
      min-width: 0;
      appearance: none;
      border-radius: 10px;
      padding: 11px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: var(--text);
      text-align: center;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .btn.primary {
      background: #0284c7;
      border-color: #0ea5e9;
      color: #ffffff;
    }
    .btn.accent {
      background: #2563eb;
      border-color: #3b82f6;
      color: #ffffff;
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .security-note {
      font-size: 11px;
      color: var(--muted);
      line-height: 1.5;
      border-top: 1px solid rgba(51, 65, 85, 0.7);
      padding-top: 12px;
      overflow-wrap: anywhere;
    }
    .hidden { display: none !important; }
    @media (max-width: 480px) {
      body { padding: 12px; }
      .card { padding: 16px; }
      .qr-shell { width: 210px; padding: 12px; }
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="brand-title">Starfire · 115 扫码登录</div>
      <span class="mode-pill" id="modeBadge">${escapeHtml(modeBadge)}</span>
    </div>
    <p class="subtitle">用手机浏览器打开本页时，按下方<strong> 2 步快捷操作</strong>（存图 → 打开 115 扫一扫选相册）即可完成登录；确认后凭证自动存入电脑系统钥匙串。</p>

    <div class="qr-shell" id="qrShell">
      <div id="qrSvgWrap">${params.initialQrSvg}</div>
      <img id="qrPngImg" class="qr-png hidden" alt="115 扫码登录二维码" />
      <div class="qr-overlay" id="qrOverlay">
        <div class="big-icon" id="overlayIcon">✅</div>
        <div id="overlayText">登录成功</div>
      </div>
    </div>
    <p class="qr-hint">提示：iPhone / Android 也可直接<strong>长按上方二维码</strong> → 存储到照片</p>

    <div class="mobile-box" id="mobileBox">
      <div class="mobile-box-title">📱 手机单机 2 步完成登录</div>
      <div class="mobile-actions">
        <button type="button" class="btn accent" id="saveQrBtn">① 保存二维码图片到相册</button>
        <button type="button" class="btn" id="openScanBtn">② 打开 115 扫一扫（右下角选相册）</button>
      </div>
    </div>

    <div class="status-box">
      <span class="dot" id="statusDot"></span>
      <div style="min-width:0;">
        <div class="status-title" id="statusTitle">等待手机扫码…</div>
        <div class="status-msg" id="statusMsg">${escapeHtml(params.initialMessage)}</div>
      </div>
    </div>

    <div id="terminalSection" class="${params.initialMode === "openapi" ? "hidden" : ""}">
      <div class="section-label">
        <span>登录通道（建议用小程序端，避免挤掉手机/电脑登录）</span>
      </div>
      <div class="chips" id="appChips">${appButtons}</div>
    </div>

    <div class="actions">
      <button type="button" class="btn primary" id="refreshBtn">刷新二维码</button>
      <button type="button" class="btn" id="cancelBtn">取消并关闭</button>
    </div>

    <div class="security-note">
      ${securityCopy}${params.hasClientId ? "（已检测到 PAN115_CLIENT_ID，可选官方 Open API 模式）" : ""}
    </div>
  </main>

  <script>
    (function () {
      var TOKEN = ${safeJsJson(params.sessionToken)};
      var currentApp = ${safeJsJson(params.initialApp)};
      var currentMode = ${safeJsJson(params.initialMode)};
      var currentPngDataUrl = "";
      var currentPngBlob = null;
      var pngRenderSeq = 0;
      var stopped = false;

      var statusDot = document.getElementById("statusDot");
      var statusTitle = document.getElementById("statusTitle");
      var statusMsg = document.getElementById("statusMsg");
      var qrSvgWrap = document.getElementById("qrSvgWrap");
      var qrPngImg = document.getElementById("qrPngImg");
      var qrOverlay = document.getElementById("qrOverlay");
      var overlayIcon = document.getElementById("overlayIcon");
      var overlayText = document.getElementById("overlayText");
      var saveQrBtn = document.getElementById("saveQrBtn");
      var openScanBtn = document.getElementById("openScanBtn");
      var refreshBtn = document.getElementById("refreshBtn");
      var cancelBtn = document.getElementById("cancelBtn");
      var appChips = document.getElementById("appChips");

      var TITLES = {
        waiting: "等待手机扫码…",
        scanned: "已扫码，请在手机确认登录",
        authorized: "登录成功！凭证已安全存入电脑钥匙串",
        expired: "二维码已过期",
        canceled: "登录已取消",
        error: "登录遇到问题",
        idle: "未启动会话"
      };

      function dataUrlToBlob(dataUrl) {
        if (typeof atob !== "function" || typeof Blob !== "function" || typeof Uint8Array !== "function") {
          return null;
        }
        var parts = dataUrl.split(",");
        if (parts.length < 2) return null;
        var binary = atob(parts[1]);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type: "image/png" });
      }

      function setTerminalControlsDisabled(disabled) {
        if (refreshBtn) refreshBtn.disabled = disabled;
        if (cancelBtn) cancelBtn.disabled = disabled;
        if (saveQrBtn) saveQrBtn.disabled = disabled;
        if (openScanBtn) openScanBtn.disabled = disabled;
        var btns = appChips ? appChips.querySelectorAll("button[data-app]") : [];
        for (var i = 0; i < btns.length; i++) {
          btns[i].disabled = disabled;
        }
      }

      function syncQrPngFromSvg(svgMarkup) {
        var seq = ++pngRenderSeq;
        currentPngDataUrl = "";
        currentPngBlob = null;
        if (!svgMarkup || typeof document.createElement !== "function" || typeof Image !== "function") {
          return;
        }
        try {
          var img = new Image();
          img.onload = function () {
            if (seq !== pngRenderSeq) return;
            try {
              var canvas = document.createElement("canvas");
              canvas.width = 640;
              canvas.height = 640;
              var ctx = canvas.getContext && canvas.getContext("2d");
              if (!ctx) return;
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, 640, 640);
              ctx.drawImage(img, 24, 24, 592, 592);
              var dataUrl = canvas.toDataURL("image/png");
              if (seq !== pngRenderSeq) return;
              currentPngDataUrl = dataUrl;
              if (typeof canvas.toBlob === "function") {
                canvas.toBlob(function (blob) {
                  if (seq === pngRenderSeq && blob) {
                    currentPngBlob = blob;
                  }
                }, "image/png");
              } else {
                currentPngBlob = dataUrlToBlob(dataUrl);
              }
              if (qrPngImg && currentPngDataUrl) {
                qrPngImg.src = currentPngDataUrl;
                qrPngImg.classList.remove("hidden");
                qrSvgWrap.classList.add("hidden");
              }
            } catch (_canvasErr) {
              // Keep inline SVG visible as fallback
            }
          };
          img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgMarkup);
        } catch (_err) {
          // Keep inline SVG visible as fallback
        }
      }

      function applyState(data) {
        if (!data) return;
        var st = data.status || "waiting";
        statusDot.className = "dot " + st;
        statusTitle.textContent = TITLES[st] || st;
        statusMsg.textContent = data.message || "";

        if (data.qrSvg) {
          qrSvgWrap.innerHTML = data.qrSvg;
          qrSvgWrap.classList.remove("hidden");
          if (qrPngImg) qrPngImg.classList.add("hidden");
          syncQrPngFromSvg(data.qrSvg);
        }
        if (data.app) {
          currentApp = data.app;
          var btns = appChips ? appChips.querySelectorAll("button[data-app]") : [];
          for (var i = 0; i < btns.length; i++) {
            btns[i].classList.toggle("active", btns[i].getAttribute("data-app") === currentApp);
          }
        }

        if (st === "authorized") {
          stopped = true;
          overlayIcon.textContent = "✅";
          overlayText.textContent = (data.accountLabel ? data.accountLabel + " · " : "") + "已安全写入电脑钥匙串，可关闭此页面";
          qrOverlay.classList.add("show");
          setTerminalControlsDisabled(true);
        } else if (st === "expired" || st === "canceled" || st === "error") {
          overlayIcon.textContent = st === "expired" ? "⏱️" : "⚠️";
          overlayText.textContent = st === "expired" ? "二维码已过期，点击下方刷新" : (data.message || "会话已结束");
          qrOverlay.classList.add("show");
          if (st === "canceled") {
            stopped = true;
            setTerminalControlsDisabled(true);
          }
        } else {
          qrOverlay.classList.remove("show");
        }
      }

      async function poll() {
        if (stopped) return;
        try {
          var res = await fetch("/api/state", {
            headers: { "X-Starfire-Token": TOKEN },
            cache: "no-store"
          });
          if (!res.ok) {
            throw new Error("HTTP " + res.status);
          }
          var data = await res.json();
          applyState(data);
        } catch (_err) {
          if (!stopped) {
            statusMsg.textContent = "本机登录服务已关闭，请回到 agy 查看状态或重新发起扫码。";
            stopped = true;
          }
        }
        if (!stopped) {
          setTimeout(poll, 1200);
        }
      }

      async function refreshQr(nextApp) {
        refreshBtn.disabled = true;
        var wasStopped = stopped;
        try {
          var res = await fetch("/api/refresh", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Starfire-Token": TOKEN
            },
            body: JSON.stringify({ app: nextApp || currentApp, mode: currentMode })
          });
          var data = {};
          try {
            data = await res.json();
          } catch (_e) {
            // ignore non-json
          }
          if (!res.ok) {
            applyState({
              status: res.status === 410 ? "canceled" : "error",
              message: data.message || (res.status === 410 ? "登录会话已关闭，请回到 agy 重新发起扫码。" : "刷新二维码失败 (HTTP " + res.status + ")")
            });
            return;
          }
          stopped = false;
          applyState(data);
          if (wasStopped && !stopped) {
            setTimeout(poll, 1200);
          }
        } catch (err) {
          applyState({ status: "error", message: "刷新二维码失败：" + String(err) });
        } finally {
          if (!stopped) refreshBtn.disabled = false;
        }
      }

      if (openScanBtn) {
        openScanBtn.addEventListener("click", function () {
          statusMsg.textContent = "正在打开 115 扫一扫… 打开后点击右下角「相册」选择刚保存的二维码即可确认登录。";
          window.location.href = "oof.disk://scan";
        });
      }

      if (saveQrBtn) {
        saveQrBtn.addEventListener("click", async function () {
          var blob = currentPngBlob || (currentPngDataUrl ? dataUrlToBlob(currentPngDataUrl) : null);
          if (!currentPngDataUrl && !blob) {
            statusMsg.textContent = "请直接长按上方二维码或截图保存，然后点击「打开 115 扫一扫」从相册识别。";
            return;
          }
          try {
            if (blob && typeof navigator !== "undefined" && navigator.share && typeof File === "function") {
              var file = new File([blob], "115-login-qr.png", { type: "image/png" });
              if (!navigator.canShare || navigator.canShare({ files: [file] })) {
                await navigator.share({ files: [file], title: "115 扫码登录二维码" });
                statusMsg.textContent = "已调起系统保存/分享面板，保存后点「打开 115 扫一扫」选相册即可。";
                return;
              }
            }
          } catch (_shareErr) {
            // Fall through to anchor download
          }
          try {
            var a = document.createElement("a");
            a.href = currentPngDataUrl;
            a.download = "115-login-qr.png";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            statusMsg.textContent = "已触发下载 115-login-qr.png（iPhone 也可直接长按上方二维码 → 存储到照片）。";
          } catch (_dlErr) {
            statusMsg.textContent = "请直接长按上方二维码 → 存储到照片，再点「打开 115 扫一扫」。";
          }
        });
      }

      refreshBtn.addEventListener("click", function () {
        refreshQr(currentApp);
      });

      cancelBtn.addEventListener("click", async function () {
        stopped = true;
        try {
          await fetch("/api/cancel", {
            method: "POST",
            headers: { "X-Starfire-Token": TOKEN }
          });
        } catch (_err) {
          // ignore
        }
        applyState({ status: "canceled", message: "已手动取消登录并关闭本机服务与临时隧道。" });
      });

      if (appChips) {
        appChips.addEventListener("click", function (ev) {
          var target = ev.target;
          if (!target || target.tagName !== "BUTTON") return;
          var nextApp = target.getAttribute("data-app");
          if (nextApp && nextApp !== currentApp) {
            refreshQr(nextApp);
          }
        });
      }

      syncQrPngFromSvg(qrSvgWrap ? qrSvgWrap.innerHTML : "");
      setTimeout(poll, 1000);
    })();
  </script>
</body>
</html>`;
}

interface ActiveSession {
  server: Server;
  port: number;
  sessionToken: string;
  remoteAccess: Pan115QrRemoteAccess;
  localLoginUrl: string;
  publicOrigin?: string;
  publicHost?: string;
  publicLoginUrl?: string;
  stopTunnel?: () => Promise<void>;
  mode: Pan115QrLoginMode;
  app: Pan115QrLoginApp;
  clientId?: string;
  hasClientId: boolean;
  status: Pan115QrSessionStatus;
  message: string;
  accountLabel?: string;
  savedKeys: SecretKey[];
  expiresAtMs: number;
  tokenBundle: QrTokenBundle;
  pollGeneration: number;
  pollAbort: AbortController;
  ttlTimer: NodeJS.Timeout;
  lingerTimer?: NodeJS.Timeout;
  browserOpened: boolean;
  closed: boolean;
}

export class Pan115QrAuthManager {
  private readonly fetchImpl: FetchLike;
  private readonly qrApiBaseUrl: string;
  private readonly passportApiBaseUrl: string;
  private readonly sessionTtlMs: number;
  private readonly postSuccessLingerMs: number;
  private readonly pollIntervalMs: number;
  private readonly upstreamTimeoutMs: number;
  private readonly pollTimeoutMs: number;
  private readonly cancelCloseDelayMs: number;
  private readonly tunnelReadyTimeoutMs: number;
  private readonly openBrowserImpl: (url: string) => Promise<boolean>;
  private readonly startTunnelImpl: TunnelStarter;

  private activeSession: ActiveSession | null = null;
  private sessionMutex: Promise<void> = Promise.resolve();
  private lastSnapshot: Pan115QrStatusSnapshot = {
    active: false,
    mode: "cookie",
    app: "alipaymini",
    remoteAccess: "local",
    status: "idle",
    savedKeys: [],
    message: "当前没有进行中的 115 扫码登录会话。"
  };

  constructor(private readonly options: Pan115QrAuthManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.qrApiBaseUrl = (options.qrApiBaseUrl ?? "https://qrcodeapi.115.com").replace(/\/+$/, "");
    this.passportApiBaseUrl = (options.passportApiBaseUrl ?? "https://passportapi.115.com").replace(
      /\/+$/,
      ""
    );
    this.sessionTtlMs = options.sessionTtlMs ?? 300_000;
    this.postSuccessLingerMs = options.postSuccessLingerMs ?? 15_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 800;
    this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.cancelCloseDelayMs = options.cancelCloseDelayMs ?? 30;
    this.tunnelReadyTimeoutMs = options.tunnelReadyTimeoutMs ?? DEFAULT_TUNNEL_READY_TIMEOUT_MS;
    this.openBrowserImpl = options.openBrowserImpl ?? defaultOpenBrowser;
    this.startTunnelImpl = options.startTunnelImpl ?? startEphemeralHttpsTunnel;
  }

  private isAllowedOriginOrHost(req: IncomingMessage, session: ActiveSession): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    const allowedHosts = new Set<string>([
      `127.0.0.1:${session.port}`,
      `localhost:${session.port}`
    ]);
    if (session.publicHost) {
      allowedHosts.add(session.publicHost);
    }
    if (!allowedHosts.has(host)) {
      return false;
    }

    const origin = req.headers.origin;
    if (origin) {
      const normalized = origin.toLowerCase();
      const allowedOrigins = new Set<string>([
        `http://127.0.0.1:${session.port}`,
        `http://localhost:${session.port}`
      ]);
      if (session.publicOrigin) {
        allowedOrigins.add(session.publicOrigin);
      }
      if (!allowedOrigins.has(normalized)) {
        return false;
      }
    }
    return true;
  }

  private async requestQrToken(
    mode: Pan115QrLoginMode,
    app: Pan115QrLoginApp,
    clientId?: string,
    externalSignal?: AbortSignal
  ): Promise<QrTokenBundle> {
    const signal = createRequestSignal(this.upstreamTimeoutMs, externalSignal);

    if (mode === "openapi") {
      const resolvedClientId =
        clientId?.trim() || (await this.options.secretStore.getSecret("PAN115_CLIENT_ID"));
      if (!resolvedClientId) {
        throw new Error(
          "官方 Open API 扫码模式需要 PAN115_CLIENT_ID。若无 AppID，请改用默认的 cookie 免 AppID 快捷扫码模式。"
        );
      }

      const { codeVerifier, codeChallenge } = generatePkcePair();
      const endpoint = `${this.passportApiBaseUrl}/open/authDeviceCode`;
      assertSafeOutboundUrl(endpoint, {
        allowedHostSuffixes: ["passportapi.115.com", "115.com"]
      });

      const form = new URLSearchParams();
      form.set("client_id", resolvedClientId);
      form.set("code_challenge", codeChallenge);
      form.set("code_challenge_method", "sha256");

      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": DEFAULT_QR_USER_AGENT,
          Accept: "application/json"
        },
        body: form.toString(),
        signal
      });

      if (!res.ok) {
        throw new Error(`115 Open API 获取设备码失败 (HTTP ${res.status})`);
      }

      const payload = (await res.json()) as QrTokenApiResponse;
      if (!payload.data?.uid || !payload.data.sign || payload.data.time === undefined) {
        throw new Error(
          `115 Open API 返回无效设备码：${redactString(payload.message ?? payload.error ?? "missing uid/sign")}`
        );
      }

      const qrContent = normalizeQrContent(payload.data.qrcode, payload.data.uid);
      const qrSvg = renderSVG(qrContent, {
        ecc: "M",
        border: 2,
        pixelSize: 8,
        whiteColor: "#ffffff",
        blackColor: "#0f172a"
      });

      return {
        uid: payload.data.uid,
        time: payload.data.time,
        sign: payload.data.sign,
        qrContent,
        qrSvg,
        codeVerifier
      };
    }

    const endpoint = `${this.qrApiBaseUrl}/api/1.0/${app}/1.0/token/`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["qrcodeapi.115.com", "115.com"]
    });

    const res = await this.fetchImpl(endpoint, {
      method: "GET",
      headers: {
        "User-Agent": DEFAULT_QR_USER_AGENT,
        Accept: "application/json"
      },
      signal
    });

    if (!res.ok) {
      throw new Error(`获取 115 登录二维码失败 (HTTP ${res.status})`);
    }

    const payload = (await res.json()) as QrTokenApiResponse;
    if (!payload.data?.uid || !payload.data.sign || payload.data.time === undefined) {
      throw new Error(
        `115 二维码接口返回异常：${redactString(payload.message ?? payload.error ?? "missing uid/sign")}`
      );
    }

    const qrContent = normalizeQrContent(payload.data.qrcode, payload.data.uid);
    const qrSvg = renderSVG(qrContent, {
      ecc: "M",
      border: 2,
      pixelSize: 8,
      whiteColor: "#ffffff",
      blackColor: "#0f172a"
    });

    return {
      uid: payload.data.uid,
      time: payload.data.time,
      sign: payload.data.sign,
      qrContent,
      qrSvg
    };
  }

  private async exchangeAuthorizedCredentials(
    session: ActiveSession,
    bundle: QrTokenBundle,
    externalSignal?: AbortSignal
  ): Promise<{ savedKeys: SecretKey[]; accountLabel: string }> {
    const signal = createRequestSignal(this.upstreamTimeoutMs, externalSignal);

    if (session.mode === "openapi") {
      const endpoint = `${this.passportApiBaseUrl}/open/deviceCodeToToken`;
      assertSafeOutboundUrl(endpoint, {
        allowedHostSuffixes: ["passportapi.115.com", "115.com"]
      });

      const form = new URLSearchParams();
      form.set("uid", bundle.uid);
      form.set("code_verifier", bundle.codeVerifier ?? "");

      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": DEFAULT_QR_USER_AGENT,
          Accept: "application/json"
        },
        body: form.toString(),
        signal
      });

      if (!res.ok) {
        throw new Error(`115 Open API 换取 Token 失败 (HTTP ${res.status})`);
      }

      const payload = (await res.json()) as OpenApiTokenResponse;
      const accessToken = payload.data?.access_token?.trim();
      const refreshToken = payload.data?.refresh_token?.trim();
      if (!accessToken) {
        throw new Error(
          `115 Open API 未返回 access_token：${redactString(payload.message ?? payload.error ?? "empty token")}`
        );
      }

      const savedKeys: SecretKey[] = [];
      await this.options.secretStore.setSecret("PAN115_ACCESS_TOKEN", accessToken);
      savedKeys.push("PAN115_ACCESS_TOKEN");
      if (refreshToken) {
        await this.options.secretStore.setSecret("PAN115_REFRESH_TOKEN", refreshToken);
        savedKeys.push("PAN115_REFRESH_TOKEN");
      }

      return { savedKeys, accountLabel: "115 Open API 已授权" };
    }

    const endpoint = `${this.passportApiBaseUrl}/app/1.0/${session.app}/1.0/login/qrcode`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["passportapi.115.com", "115.com"]
    });

    const form = new URLSearchParams();
    form.set("account", bundle.uid);
    form.set("app", session.app);

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": DEFAULT_QR_USER_AGENT,
        Accept: "application/json"
      },
      body: form.toString(),
      signal
    });

    if (!res.ok) {
      throw new Error(`115 扫码登录换取凭证失败 (HTTP ${res.status})`);
    }

    const payload = (await res.json()) as QrCookieLoginResponse;
    const setCookieHeader =
      typeof res.headers?.get === "function" ? res.headers.get("set-cookie") : null;
    const cookieStr = buildCanonical115Cookie(payload.data?.cookie, setCookieHeader);
    if (!cookieStr) {
      throw new Error(
        `115 登录成功但未解析到完整 Cookie（UID/CID/SEID）：${redactString(payload.message ?? payload.error ?? "missing cookie")}`
      );
    }

    await this.options.secretStore.setSecret("PAN115_COOKIE", cookieStr);
    return {
      savedKeys: ["PAN115_COOKIE"],
      accountLabel: maskAccountLabel(payload.data?.user_name, payload.data?.user_id)
    };
  }

  private snapshotOf(
    session: ActiveSession,
    includeQrPayload = false
  ): Pan115QrStatusSnapshot & { qrSvg?: string; qrContent?: string } {
    const isActive = !session.closed && this.activeSession === session;
    const primaryUrl = session.publicLoginUrl ?? session.localLoginUrl;
    const base: Pan115QrStatusSnapshot = {
      active: isActive,
      mode: session.mode,
      app: session.app,
      remoteAccess: session.remoteAccess,
      status: session.status,
      loginUrl: isActive ? primaryUrl : undefined,
      localLoginUrl: isActive ? session.localLoginUrl : undefined,
      publicLoginUrl: isActive ? session.publicLoginUrl : undefined,
      browserOpened: session.browserOpened,
      accountLabel: session.accountLabel,
      savedKeys: [...session.savedKeys],
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      message: session.message
    };
    this.lastSnapshot = { ...base };
    return includeQrPayload
      ? {
          ...base,
          qrSvg: session.tokenBundle.qrSvg,
          qrContent: session.tokenBundle.qrContent
        }
      : base;
  }

  private startPollLoop(session: ActiveSession): void {
    const generation = session.pollGeneration;
    const bundle = session.tokenBundle;
    const signal = session.pollAbort.signal;

    void (async () => {
      let consecutiveErrors = 0;
      while (
        this.activeSession === session &&
        !session.closed &&
        session.pollGeneration === generation &&
        !signal.aborted &&
        (session.status === "waiting" || session.status === "scanned")
      ) {
        try {
          const statusUrl = new URL(`${this.qrApiBaseUrl}/get/status/`);
          statusUrl.searchParams.set("uid", bundle.uid);
          statusUrl.searchParams.set("time", String(bundle.time));
          statusUrl.searchParams.set("sign", bundle.sign);
          statusUrl.searchParams.set("_", String(Date.now()));

          assertSafeOutboundUrl(statusUrl.toString(), {
            allowedHostSuffixes: ["qrcodeapi.115.com", "115.com"]
          });

          const res = await this.fetchImpl(statusUrl.toString(), {
            method: "GET",
            headers: {
              "User-Agent": DEFAULT_QR_USER_AGENT,
              Accept: "application/json"
            },
            signal: createRequestSignal(this.pollTimeoutMs, signal)
          });

          if (
            this.activeSession !== session ||
            session.closed ||
            session.pollGeneration !== generation ||
            signal.aborted
          ) {
            return;
          }

          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }

          const payload = (await res.json()) as QrStatusApiResponse;
          consecutiveErrors = 0;

          if (payload.state === 0 || payload.code === 40199002) {
            session.status = "expired";
            session.message = "二维码已过期，请点击网页上的「刷新二维码」重新生成。";
            this.snapshotOf(session);
            return;
          }

          const qrStatus = payload.data?.status;
          if (qrStatus === 1) {
            session.status = "scanned";
            session.message = "已检测到手机扫码，请在 115 App 上点击「确认登录」。";
            this.snapshotOf(session);
          } else if (qrStatus === 2) {
            try {
              const { savedKeys, accountLabel } = await this.exchangeAuthorizedCredentials(
                session,
                bundle,
                signal
              );
              if (
                this.activeSession !== session ||
                session.closed ||
                session.pollGeneration !== generation
              ) {
                return;
              }
              session.status = "authorized";
              session.savedKeys = savedKeys;
              session.accountLabel = accountLabel;
              session.message = `登录成功（${accountLabel}），已安全写入电脑系统钥匙串：${savedKeys.join(", ")}。临时登录页与隧道将在数秒后自动关闭。`;
              this.snapshotOf(session);
              this.schedulePostTerminalShutdown(session);
              return;
            } catch (err) {
              if (this.activeSession !== session || session.closed) return;
              session.status = "error";
              session.message = redactString(`扫码确认后保存凭证失败：${(err as Error).message}`);
              this.snapshotOf(session);
              return;
            }
          } else if (qrStatus === -1) {
            session.status = "expired";
            session.message = "二维码已过期，请点击「刷新二维码」重新生成。";
            this.snapshotOf(session);
            return;
          } else if (qrStatus === -2) {
            session.status = "canceled";
            session.message = "已在手机 115 App 取消登录。";
            this.snapshotOf(session);
            this.schedulePostTerminalShutdown(session);
            return;
          }
        } catch (err) {
          if (
            signal.aborted ||
            this.activeSession !== session ||
            session.closed ||
            session.pollGeneration !== generation
          ) {
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            session.status = "error";
            session.message = redactString(
              `轮询 115 扫码状态多次失败（${(err as Error).message}），请检查网络后点击刷新。`
            );
            this.snapshotOf(session);
            return;
          }
        }

        await sleepWithAbort(this.pollIntervalMs, signal);
      }
    })();
  }

  private schedulePostTerminalShutdown(session: ActiveSession): void {
    if (session.lingerTimer) {
      clearTimeout(session.lingerTimer);
    }
    session.lingerTimer = setTimeout(() => {
      if (this.activeSession === session) {
        void this.closeActiveSession();
      }
    }, this.postSuccessLingerMs);
    session.lingerTimer.unref();
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 16_384) {
        throw new Error("Request body too large");
      }
      chunks.push(buf);
    }
    if (chunks.length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    } catch {
      return {};
    }
  }

  private writeSecurityHeaders(res: ServerResponse, isHtml = false): void {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isHtml) {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      );
    }
  }

  async dispatchHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.handleHttpRequest(req, res, this.activeSession);
  }

  async startSession(opts: StartPan115QrLoginOptions = {}): Promise<Pan115QrStatusSnapshot> {
    let result!: Pan115QrStatusSnapshot;
    const run = this.sessionMutex.then(async () => {
      result = await this.startSessionLocked(opts);
    });
    this.sessionMutex = run.catch(() => {
      // Keep mutex chain healthy on failure
    });
    await run;
    return result;
  }

  private async startSessionLocked(opts: StartPan115QrLoginOptions): Promise<Pan115QrStatusSnapshot> {
    await this.closeActiveSession();

    const mode: Pan115QrLoginMode = opts.mode ?? "cookie";
    const app = normalizeApp(opts.app);
    const remoteAccess: Pan115QrRemoteAccess = opts.remoteAccess ?? "local";
    const hasClientId = Boolean(
      opts.clientId?.trim() || (await this.options.secretStore.getSecret("PAN115_CLIENT_ID"))
    );

    const tokenBundle = await this.requestQrToken(mode, app, opts.clientId);
    const sessionToken = randomBytes(24).toString("hex");
    const expiresAtMs = Date.now() + this.sessionTtlMs;

    let sessionRef: ActiveSession | null = null;

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res, sessionRef);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    const port = address.port;
    const localBaseUrl = `http://127.0.0.1:${port}`;
    const localLoginUrl = `${localBaseUrl}/?s=${sessionToken}`;

    let publicOrigin: string | undefined;
    let publicHost: string | undefined;
    let publicLoginUrl: string | undefined;
    let stopTunnel: (() => Promise<void>) | undefined;

    if (remoteAccess === "tunnel") {
      let handle: TunnelHandle | undefined;
      try {
        handle = await this.startTunnelImpl(localBaseUrl, this.tunnelReadyTimeoutMs);
        const validated = validatePublicTunnelOrigin(handle.publicOrigin);
        publicOrigin = validated.origin;
        publicHost = validated.host;
        publicLoginUrl = `${validated.origin}/?s=${sessionToken}`;
        stopTunnel = handle.stop;
      } catch (err) {
        if (handle) {
          await handle.stop().catch(() => {});
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
        });
        throw err;
      }
    }

    const ttlTimer = setTimeout(() => {
      if (sessionRef && this.activeSession === sessionRef && !sessionRef.closed) {
        sessionRef.status = "expired";
        sessionRef.message = "扫码登录会话已超时（5 分钟）并自动关闭，请重新发起扫码登录。";
        this.snapshotOf(sessionRef);
        void this.closeActiveSession();
      }
    }, this.sessionTtlMs);
    ttlTimer.unref();

    sessionRef = {
      server,
      port,
      sessionToken,
      remoteAccess,
      localLoginUrl,
      publicOrigin,
      publicHost,
      publicLoginUrl,
      stopTunnel,
      mode,
      app,
      clientId: opts.clientId?.trim() || undefined,
      hasClientId,
      status: "waiting",
      message:
        remoteAccess === "tunnel"
          ? "请在手机浏览器打开临时 HTTPS 网址，保存二维码后点击「打开 115 扫一扫」从相册识别确认。"
          : "请用手机 115 App 扫描页面上的二维码并确认登录。",
      savedKeys: [],
      expiresAtMs,
      tokenBundle,
      pollGeneration: 1,
      pollAbort: new AbortController(),
      ttlTimer,
      browserOpened: false,
      closed: false
    };

    this.activeSession = sessionRef;
    this.startPollLoop(sessionRef);

    const shouldOpenBrowser = opts.openBrowser ?? remoteAccess === "local";
    if (shouldOpenBrowser) {
      try {
        sessionRef.browserOpened = await this.openBrowserImpl(localLoginUrl);
      } catch {
        sessionRef.browserOpened = false;
      }
    }

    return this.snapshotOf(sessionRef);
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    session: ActiveSession | null
  ): Promise<void> {
    if (!session || session.closed || this.activeSession !== session) {
      this.writeSecurityHeaders(res);
      res.writeHead(410, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "session_closed", message: "登录会话已关闭。" }));
      return;
    }

    if (!this.isAllowedOriginOrHost(req, session)) {
      this.writeSecurityHeaders(res);
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden_origin" }));
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${session.port}`);
    const isRootHtml = req.method === "GET" && reqUrl.pathname === "/";
    const headerToken = String(req.headers["x-starfire-token"] ?? "");
    const queryToken = isRootHtml ? (reqUrl.searchParams.get("s") ?? "") : "";
    const providedToken = isRootHtml ? headerToken || queryToken : headerToken;

    if (!providedToken || !safeTokenEquals(providedToken, session.sessionToken)) {
      this.writeSecurityHeaders(res);
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_session_token" }));
      return;
    }

    if (isRootHtml) {
      this.writeSecurityHeaders(res, true);
      const html = renderPan115QrLoginHtml({
        sessionToken: session.sessionToken,
        initialMode: session.mode,
        initialApp: session.app,
        remoteAccess: session.remoteAccess,
        initialStatus: session.status,
        initialMessage: session.message,
        initialQrSvg: session.tokenBundle.qrSvg,
        initialQrContent: session.tokenBundle.qrContent,
        hasClientId: session.hasClientId,
        expiresAtIso: new Date(session.expiresAtMs).toLocaleTimeString("zh-CN", {
          hour12: false
        })
      });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/state") {
      this.writeSecurityHeaders(res);
      const snap = this.snapshotOf(session, false);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(snap));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/refresh") {
      this.writeSecurityHeaders(res);
      if (session.status === "authorized") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(this.snapshotOf(session, false)));
        return;
      }

      const gen = ++session.pollGeneration;
      session.pollAbort.abort();
      const abortCtrl = new AbortController();
      session.pollAbort = abortCtrl;

      try {
        const body = await this.readJsonBody(req);
        const nextApp = normalizeApp(typeof body.app === "string" ? body.app : session.app);
        const nextMode: Pan115QrLoginMode =
          body.mode === "openapi" ? "openapi" : session.mode;

        const nextBundle = await this.requestQrToken(
          nextMode,
          nextApp,
          session.clientId,
          abortCtrl.signal
        );

        const currentStatus = session.status as Pan115QrSessionStatus;
        if (
          this.activeSession !== session ||
          session.closed ||
          currentStatus === "authorized" ||
          currentStatus === "canceled"
        ) {
          res.writeHead(410, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "session_closed", message: "登录会话已结束。" }));
          return;
        }
        if (session.pollGeneration !== gen) {
          res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "refresh_superseded", message: "已有更新的二维码刷新请求。" }));
          return;
        }

        session.app = nextApp;
        session.mode = nextMode;
        session.tokenBundle = nextBundle;
        session.status = "waiting";
        session.message = "二维码已刷新，请用手机 115 App 扫码确认登录。";
        this.startPollLoop(session);

        const snap = this.snapshotOf(session, true);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(snap));
      } catch (err) {
        if (this.activeSession !== session || session.closed || session.pollGeneration !== gen) {
          res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "refresh_aborted", message: "刷新请求已被取消或替换。" }));
          return;
        }
        session.status = "error";
        session.message = redactString(`刷新二维码失败：${(err as Error).message}`);
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(this.snapshotOf(session, false)));
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/cancel") {
      this.writeSecurityHeaders(res);
      session.status = "canceled";
      session.message = "用户已取消 115 扫码登录。";
      this.detachSession(session);
      const snap = this.getStatus();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });

      const scheduleClose = () => {
        const timer = setTimeout(() => {
          void this.closeServerResources(session);
        }, this.cancelCloseDelayMs);
        timer.unref();
      };

      if (typeof res.once === "function") {
        res.once("finish", scheduleClose);
        res.end(JSON.stringify(snap));
      } else {
        res.end(JSON.stringify(snap));
        void this.closeServerResources(session);
      }
      return;
    }

    this.writeSecurityHeaders(res);
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  private detachSession(session: ActiveSession): void {
    if (this.activeSession === session) {
      this.activeSession = null;
    }
    session.closed = true;
    clearTimeout(session.ttlTimer);
    if (session.lingerTimer) {
      clearTimeout(session.lingerTimer);
    }
    session.pollAbort.abort();
    this.lastSnapshot = {
      active: false,
      mode: session.mode,
      app: session.app,
      remoteAccess: session.remoteAccess,
      status: session.status,
      accountLabel: session.accountLabel,
      savedKeys: [...session.savedKeys],
      message: session.message
    };
  }

  private async closeServerResources(session: ActiveSession): Promise<void> {
    const closeTunnelPromise = session.stopTunnel
      ? session.stopTunnel().catch(() => {
          // ignore tunnel stop errors
        })
      : Promise.resolve();

    const closeHttpPromise = new Promise<void>((resolve) => {
      try {
        session.server.close(() => resolve());
        if (typeof session.server.closeAllConnections === "function") {
          session.server.closeAllConnections();
        }
      } catch {
        resolve();
      }
    });

    await Promise.all([closeTunnelPromise, closeHttpPromise]);
  }

  getStatus(): Pan115QrStatusSnapshot {
    if (this.activeSession && !this.activeSession.closed) {
      if (Date.now() < this.activeSession.expiresAtMs) {
        return this.snapshotOf(this.activeSession, false);
      }
      const timedOutStatus: Pan115QrSessionStatus =
        this.activeSession.status === "waiting" || this.activeSession.status === "scanned"
          ? "expired"
          : this.activeSession.status;
      return {
        ...this.snapshotOf(this.activeSession, false),
        active: false,
        status: timedOutStatus,
        loginUrl: undefined,
        localLoginUrl: undefined,
        publicLoginUrl: undefined
      };
    }
    return {
      ...this.lastSnapshot,
      active: false,
      loginUrl: undefined,
      localLoginUrl: undefined,
      publicLoginUrl: undefined
    };
  }

  async closeActiveSession(): Promise<void> {
    const session = this.activeSession;
    if (!session) return;
    this.detachSession(session);
    await this.closeServerResources(session);
  }
}
