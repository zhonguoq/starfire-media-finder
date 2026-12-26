import type { FetchLike } from "../metadata/tmdb.js";
import type { SecretStore } from "../security/keychain.js";
import { redactString } from "../security/redactor.js";
import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type {
  Pan115OfflineRequest,
  Pan115OfflineResult,
  Pan115OfflineTaskItem,
  Pan115OfflineTaskListResult,
  Pan115ShareSaveRequest,
  Pan115ShareSaveResult
} from "../types.js";
import { safeDecodeURIComponent } from "../utils/http.js";

export const PAN115_AUTH_EXPIRED_CODE = "40140116";
export const PAN115_TOKEN_POLICY_NOTICE =
  "115 Auth & Open API Policy: Supports zero-AppID QR Cookie login (share transfer + offline download) and Open API (max 2 active Refresh Tokens per account/app; 3rd grant revokes the 1st; manage at https://115.com/?mode=device_manage).";

const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SHARE_SNAP_PAGE_LIMIT = 100;
const SHARE_SNAP_MAX_PAGES = 5;
const DEAD_SHARE_ERRNOS = new Set(["4100010", "4100011", "4100012", "4100018", "4100026"]);
const MISSING_CODE_ERRNO = "4100008";

export interface Pan115ShareInspectResult {
  checked: boolean;
  alive: boolean;
  shareTitle?: string;
  totalSizeBytes?: number;
  fileCount?: number;
  fileNames?: string[];
  errorCode?: string;
  reason?: string;
}

export interface Pan115AdapterOptions {
  secretStore: SecretStore;
  defaultCid?: string;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
  webApiBaseUrl?: string;
  webBaseUrl?: string;
  passportApiBaseUrl?: string;
}

interface Pan115ApiResponse {
  state?: boolean | number;
  code?: number | string;
  errno?: number | string;
  errNo?: number | string;
  message?: string;
  error?: string;
  error_msg?: string;
  data?: Array<{
    state?: boolean | number;
    info_hash?: string;
    task_id?: string;
    url?: string;
    code?: number | string;
    message?: string;
  }>;
  result?: Array<{
    state?: boolean | number;
    info_hash?: string;
    task_id?: string;
    url?: string;
    errcode?: number | string;
    error_msg?: string;
  }>;
}

interface Pan115RefreshResponse {
  state?: number | boolean;
  code?: number | string;
  message?: string;
  data?: {
    access_token?: string;
    refresh_token?: string;
  };
}

interface Pan115OfflineSpaceResponse {
  state?: boolean | number;
  sign?: string;
  time?: number;
  errno?: number | string;
  error_msg?: string;
}

interface Pan115ShareSnapItem {
  fid?: string | number;
  cid?: string | number;
  n?: string;
  s?: number;
}

interface Pan115ShareSnapResponse {
  state?: boolean | number;
  errno?: number | string;
  error?: string;
  data?: {
    count?: number;
    shareinfo?: {
      share_title?: string;
      share_state?: number;
    };
    list?: Pan115ShareSnapItem[];
  };
}

interface Pan115ShareReceiveResponse {
  state?: boolean | number;
  errno?: number | string;
  error?: string;
  message?: string;
}

interface Pan115TaskListResponse {
  state?: boolean | number;
  code?: number | string;
  errno?: number | string;
  message?: string;
  error?: string;
  error_msg?: string;
  count?: number;
  tasks?: Array<{
    info_hash?: string;
    name?: string;
    size?: number;
    status?: number;
    percentDone?: number;
    file_id?: string;
  }>;
  data?: {
    count?: number;
    tasks?: Array<{
      info_hash?: string;
      name?: string;
      size?: number;
      status?: number;
      percentDone?: number;
      file_id?: string;
    }>;
  };
}

function isPositiveState(state: boolean | number | undefined): boolean {
  return state === true || state === 1;
}

async function parseJsonBody<T>(
  res: Response
): Promise<{ ok: boolean; data: T | null; rawPreview: string }> {
  let rawText = "";
  try {
    rawText = await res.text();
  } catch {
    return { ok: false, data: null, rawPreview: "" };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, data: null, rawPreview: "" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, data: parsed as T, rawPreview: trimmed.slice(0, 120) };
    }
    return { ok: false, data: null, rawPreview: trimmed.slice(0, 120) };
  } catch {
    return { ok: false, data: null, rawPreview: trimmed.slice(0, 120) };
  }
}

export function isPan115ShareUrl(uri: string): boolean {
  return /^https?:\/\/(?:115|anxia|115cdn)\.com\/s\//i.test(uri.trim());
}

export function parsePan115ShareUrl(
  uri: string,
  explicitCode?: string
): { shareCode: string; receiveCode: string } | null {
  const trimmed = uri.trim();
  if (!isPan115ShareUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const match = /^\/s\/([A-Za-z0-9_-]+)/i.exec(parsed.pathname);
    if (!match?.[1]) return null;
    const rawCodeFromUrl =
      parsed.searchParams.get("password") ??
      parsed.searchParams.get("pwd") ??
      parsed.searchParams.get("receive_code") ??
      "";
    const cleanUrlCode = safeDecodeURIComponent(rawCodeFromUrl).replace(/&[a-z]+;.*$/i, "").trim();
    const receiveCode = (explicitCode?.trim() || cleanUrlCode || "").slice(0, 16);
    return {
      shareCode: match[1],
      receiveCode
    };
  } catch {
    return null;
  }
}

export function extractUidFrom115Cookie(cookie: string): string | undefined {
  const match = /\bUID=(\d+)/.exec(cookie);
  return match?.[1];
}

function isSupportedOfflineUri(uri: string): boolean {
  const lower = uri.trim().toLowerCase();
  return (
    lower.startsWith("magnet:?") ||
    lower.startsWith("ed2k://") ||
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("ftp://")
  );
}

function mapOfflineStatusLabel(status: number): string {
  switch (status) {
    case 2:
      return "已完成";
    case 1:
      return "下载中";
    case 0:
      return "排队/暂停";
    case -1:
      return "失败";
    default:
      return `状态(${status})`;
  }
}

function looksLikeCookieAuthExpired(code: string, message: string, httpStatus: number): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  if (code === "99" || code === "990001" || code === "990002") return true;
  return /请重新登录|未登录|登录已过期|not\s*login|<html|<!doctype/i.test(message);
}

function normalize115ItemId(item: Pan115ShareSnapItem): string {
  const fid = item.fid !== undefined && item.fid !== null ? String(item.fid).trim() : "";
  if (fid && fid !== "0") return fid;
  const cid = item.cid !== undefined && item.cid !== null ? String(item.cid).trim() : "";
  if (cid && cid !== "0") return cid;
  return "";
}

export class Pan115OfflineAdapter {
  private readonly defaultCid: string;
  private readonly fetchImpl: FetchLike;
  private readonly apiBaseUrl: string;
  private readonly webApiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly passportApiBaseUrl: string;
  private refreshInFlight: Promise<string | undefined> | null = null;

  constructor(private readonly options: Pan115AdapterOptions) {
    this.defaultCid = options.defaultCid ?? "0";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://proapi.115.com").replace(/\/+$/, "");
    this.webApiBaseUrl = (options.webApiBaseUrl ?? "https://webapi.115.com").replace(/\/+$/, "");
    this.webBaseUrl = (options.webBaseUrl ?? "https://115.com").replace(/\/+$/, "");
    this.passportApiBaseUrl = (options.passportApiBaseUrl ?? "https://passportapi.115.com").replace(
      /\/+$/,
      ""
    );
  }

  private async tryRefreshOpenApiToken(refreshToken: string): Promise<string | undefined> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const promise = (async () => {
      const endpoint = `${this.passportApiBaseUrl}/open/refreshToken`;
      assertSafeOutboundUrl(endpoint, {
        allowedHostSuffixes: ["passportapi.115.com", "115.com"]
      });

      const form = new URLSearchParams();
      form.set("refresh_token", refreshToken);

      try {
        const res = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json"
          },
          body: form.toString()
        });
        if (!res.ok) return undefined;
        const parsed = await parseJsonBody<Pan115RefreshResponse>(res);
        if (!parsed.ok || !parsed.data) return undefined;
        const newAccess = parsed.data.data?.access_token?.trim();
        const newRefresh = parsed.data.data?.refresh_token?.trim();
        if (!newAccess) return undefined;

        await this.options.secretStore.setSecret("PAN115_ACCESS_TOKEN", newAccess);
        if (newRefresh) {
          await this.options.secretStore.setSecret("PAN115_REFRESH_TOKEN", newRefresh);
        }
        return newAccess;
      } catch {
        return undefined;
      }
    })();

    this.refreshInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.refreshInFlight === promise) {
        this.refreshInFlight = null;
      }
    }
  }

  private async fetchWebOfflineSpace(cookie: string): Promise<{ sign: string; time: number }> {
    const spaceEndpoint = `${this.webBaseUrl}/?ct=offline&ac=space&_=${Date.now()}`;
    assertSafeOutboundUrl(spaceEndpoint, {
      allowedHostSuffixes: ["115.com", "webapi.115.com"]
    });

    const res = await this.fetchImpl(spaceEndpoint, {
      method: "GET",
      headers: {
        Cookie: cookie,
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Referer: "https://115.com/",
        Accept: "application/json"
      }
    });

    const parsed = await parseJsonBody<Pan115OfflineSpaceResponse>(res);
    const payload = parsed.data;
    if (!res.ok || !parsed.ok || !payload || !payload.sign || payload.time === undefined) {
      const code = String(payload?.errno ?? res.status);
      const msg = payload?.error_msg ?? (parsed.ok ? `HTTP ${res.status}` : `非 JSON 响应 (${parsed.rawPreview || "empty"})`);
      throw new Error(`COOKIE_OFFLINE_SPACE_FAILED:${code}:${msg}`);
    }

    return { sign: payload.sign, time: payload.time };
  }

  private async addOfflineTasksViaOpenApi(
    urls: string[],
    targetCid: string,
    accessToken: string,
    refreshToken?: string,
    allowRefresh = true
  ): Promise<Pan115OfflineResult> {
    const endpoint = `${this.apiBaseUrl}/open/offline/add_task_urls`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["proapi.115.com", "open.115.com"]
    });

    const form = new URLSearchParams();
    form.set("urls", urls.join("\n"));
    form.set("wp_path_id", targetCid);

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: form.toString()
    });

    const parsed = await parseJsonBody<Pan115ApiResponse>(res);
    const payload = parsed.data ?? {};
    const rawCode = String(payload.code ?? payload.errno ?? (res.ok ? "" : res.status));

    if (rawCode === PAN115_AUTH_EXPIRED_CODE || res.status === 401) {
      if (allowRefresh && refreshToken) {
        const refreshed = await this.tryRefreshOpenApiToken(refreshToken);
        if (refreshed) {
          return this.addOfflineTasksViaOpenApi(urls, targetCid, refreshed, refreshToken, false);
        }
      }
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: PAN115_AUTH_EXPIRED_CODE,
        message: `115 授权已失效或被踢出（错误码 ${PAN115_AUTH_EXPIRED_CODE}）：${payload.message ?? payload.error ?? "access_token invalid or expired"}。`,
        reauthGuidance:
          "排查与恢复步骤：1) 访问 https://115.com/?mode=device_manage 检查已授权设备数量（同一应用单账号最多 2 个 Refresh Token，第 3 次授权会使第 1 个失效）；2) 调用 start_115_qr_login 重新扫码授权，或使用 secrets-cli 更新钥匙串凭证。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    if (!parsed.ok) {
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "INVALID_RESPONSE",
        message: `115 Open API 返回非 JSON 响应（HTTP ${res.status}），无法确认任务提交结果。`,
        reauthGuidance: "请检查网络或重新调用 start_115_qr_login 授权后重试。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: rawCode || "PAN115_ERROR",
        message: `115 离线任务提交失败（code=${rawCode || "unknown"}）：${payload.message ?? payload.error ?? `HTTP ${res.status}`}`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const failedItems = (payload.data ?? []).filter((item) => item.state === false || item.state === 0);
    if (failedItems.length > 0 && failedItems.length === (payload.data ?? []).length) {
      const firstErr = failedItems[0];
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: String(firstErr?.code ?? "PAN115_TASK_REJECTED"),
        message: `115 离线任务被拒绝：${firstErr?.message ?? "task rejected by 115 server"}`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const taskIds = (payload.data ?? [])
      .filter((item) => item.state !== false && item.state !== 0)
      .map((item) => item.task_id ?? item.info_hash ?? "")
      .filter(Boolean);

    const partialSuffix =
      failedItems.length > 0 ? `（另有 ${failedItems.length} 项被 115 服务端拒绝）` : "";

    return {
      ok: true,
      channel: "115",
      authMode: "openapi",
      targetCid,
      submittedCount: taskIds.length > 0 ? taskIds.length : urls.length - failedItems.length,
      taskIds,
      message: `已成功提交 ${taskIds.length > 0 ? taskIds.length : urls.length - failedItems.length} 个离线下载任务至 115 网盘目录 cid=${targetCid}${partialSuffix}。`,
      tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
    };
  }

  private async addOfflineTasksViaCookie(
    urls: string[],
    targetCid: string,
    cookie: string
  ): Promise<Pan115OfflineResult> {
    const uid = extractUidFrom115Cookie(cookie);
    if (!uid) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "INVALID_COOKIE",
        message: "钥匙串中的 PAN115_COOKIE 缺少有效 UID 字段，请重新扫码登录 115。",
        reauthGuidance: "请调用 start_115_qr_login 重新扫码生成新的 115 登录凭证。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    let space: { sign: string; time: number };
    try {
      space = await this.fetchWebOfflineSpace(cookie);
    } catch (err) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "COOKIE_EXPIRED",
        message: redactString(`115 Cookie 离线会话初始化失败（可能已过期）：${(err as Error).message}`),
        reauthGuidance: "请调用 start_115_qr_login 打开本机二维码页面重新扫码登录 115。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const endpoint = `${this.webBaseUrl}/web/lixian/?ct=lixian&ac=add_task_urls`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["115.com", "webapi.115.com"]
    });

    const form = new URLSearchParams();
    form.set("uid", uid);
    form.set("sign", space.sign);
    form.set("time", String(space.time));
    form.set("wp_path_id", targetCid);
    for (const [idx, u] of urls.entries()) {
      form.set(`url[${idx}]`, u);
    }

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Referer: "https://115.com/",
        Accept: "application/json"
      },
      body: form.toString()
    });

    const parsed = await parseJsonBody<Pan115ApiResponse>(res);
    if (!parsed.ok || !parsed.data) {
      const expired = looksLikeCookieAuthExpired(String(res.status), parsed.rawPreview, res.status);
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
        message: `115 离线接口返回非 JSON 响应（HTTP ${res.status}），登录会话可能已失效或触发风控。`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115 后重试。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const payload = parsed.data;
    const rawCode = String(payload.errNo ?? payload.errno ?? payload.code ?? (res.ok ? "" : res.status));
    const rawMsg = payload.error_msg ?? payload.message ?? payload.error ?? `HTTP ${res.status}`;

    if (looksLikeCookieAuthExpired(rawCode, rawMsg, res.status)) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "COOKIE_EXPIRED",
        message: `115 扫码登录会话已失效（code=${rawCode}）：${rawMsg}`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: rawCode || "PAN115_COOKIE_OFFLINE_ERROR",
        message: `115 离线任务提交失败（code=${rawCode || "unknown"}）：${rawMsg}`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const items = payload.result ?? [];
    const failedItems = items.filter((item) => item.state === false || item.state === 0);
    if (failedItems.length > 0 && failedItems.length === items.length) {
      const firstErr = failedItems[0];
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: String(firstErr?.errcode ?? "PAN115_TASK_REJECTED"),
        message: `115 离线任务被拒绝：${firstErr?.error_msg ?? "task rejected by 115 server"}`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const taskIds = items
      .filter((item) => item.state !== false && item.state !== 0)
      .map((item) => item.info_hash ?? item.task_id ?? "")
      .filter(Boolean);

    const submittedCount = taskIds.length > 0 ? taskIds.length : urls.length - failedItems.length;
    const partialSuffix =
      failedItems.length > 0 ? `（另有 ${failedItems.length} 项被 115 服务端拒绝）` : "";

    return {
      ok: true,
      channel: "115",
      authMode: "cookie",
      targetCid,
      submittedCount,
      taskIds,
      message: `已通过 115 扫码会话成功提交 ${submittedCount} 个离线下载任务至目录 cid=${targetCid}${partialSuffix}。`,
      tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
    };
  }

  async addOfflineTasks(request: Pan115OfflineRequest): Promise<Pan115OfflineResult> {
    const targetCid = (request.targetCid ?? this.defaultCid).trim() || "0";
    const urls = request.urls.map((u) => u.trim()).filter(Boolean);

    if (urls.length === 0) {
      return {
        ok: false,
        channel: "115",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "INVALID_INPUT",
        message: "未提供有效的离线下载链接（支持 magnet/ed2k/http(s)/ftp）。",
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const shareLink = urls.find((u) => isPan115ShareUrl(u));
    if (shareLink) {
      return {
        ok: false,
        channel: "115",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "SHARE_LINK_NOT_OFFLINE",
        message: `检测到 115 分享链接（${shareLink.slice(0, 64)}），请改用 save_115_share_link 工具直接转存到您的 115 网盘，而非提交磁力离线下载。`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const invalid = urls.find((u) => !isSupportedOfflineUri(u));
    if (invalid) {
      return {
        ok: false,
        channel: "115",
        targetCid,
        submittedCount: 0,
        taskIds: [],
        errorCode: "UNSUPPORTED_URI",
        message: `不支持的离线下载链接协议：${invalid.slice(0, 48)}`,
        tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
      };
    }

    const accessToken = await this.options.secretStore.getSecret("PAN115_ACCESS_TOKEN");
    const refreshToken = await this.options.secretStore.getSecret("PAN115_REFRESH_TOKEN");
    if (accessToken) {
      return this.addOfflineTasksViaOpenApi(urls, targetCid, accessToken, refreshToken, true);
    }

    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (cookie) {
      return this.addOfflineTasksViaCookie(urls, targetCid, cookie);
    }

    return {
      ok: false,
      channel: "115",
      targetCid,
      submittedCount: 0,
      taskIds: [],
      errorCode: "MISSING_CREDENTIALS",
      message:
        "系统钥匙串中尚未配置 115 凭证（既无 PAN115_COOKIE 也无 PAN115_ACCESS_TOKEN）" +
        (refreshToken ? "（已检测到 PAN115_REFRESH_TOKEN，请重新扫码或刷新凭证）" : "") +
        "。",
      reauthGuidance:
        "最快方式：直接调用 start_115_qr_login，在自动打开的本机二维码网页中用 115 App 扫码确认即可自动写入系统钥匙串。",
      tokenPolicyNotice: PAN115_TOKEN_POLICY_NOTICE
    };
  }

  async hasCookieSession(): Promise<boolean> {
    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    return Boolean(cookie && cookie.trim().length > 0);
  }

  async inspectShareLink(
    shareUrl: string,
    extractCode?: string,
    timeoutMs = 4000,
    preloadedCookie?: string
  ): Promise<Pan115ShareInspectResult> {
    const parsed = parsePan115ShareUrl(shareUrl, extractCode);
    if (!parsed) {
      return { checked: false, alive: true };
    }

    const cookie = preloadedCookie ?? (await this.options.secretStore.getSecret("PAN115_COOKIE"));
    if (!cookie) {
      return { checked: false, alive: true };
    }

    const snapUrl = new URL(`${this.webApiBaseUrl}/share/snap`);
    snapUrl.searchParams.set("share_code", parsed.shareCode);
    snapUrl.searchParams.set("receive_code", parsed.receiveCode);
    snapUrl.searchParams.set("offset", "0");
    snapUrl.searchParams.set("limit", "20");
    snapUrl.searchParams.set("cid", "0");

    assertSafeOutboundUrl(snapUrl.toString(), {
      allowedHostSuffixes: ["webapi.115.com", "115.com"]
    });

    try {
      const res = await this.fetchImpl(snapUrl.toString(), {
        method: "GET",
        headers: {
          Cookie: cookie,
          "User-Agent": DEFAULT_WEB_USER_AGENT,
          Referer: "https://115.com/",
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(timeoutMs)
      });

      const parsedBody = await parseJsonBody<Pan115ShareSnapResponse>(res);
      if (!res.ok || !parsedBody.ok || !parsedBody.data) {
        return { checked: false, alive: true };
      }

      const payload = parsedBody.data;
      const errno = String(payload.errno ?? "");
      const errMsg = payload.error ?? "";

      if (looksLikeCookieAuthExpired(errno, errMsg, res.status)) {
        return { checked: false, alive: true };
      }

      if (!isPositiveState(payload.state)) {
        // When no receiveCode was supplied, 4100008 / "请输入访问码" means the share is password-protected, NOT dead
        if (
          parsed.receiveCode === "" &&
          (errno === MISSING_CODE_ERRNO || /访问码|提取码/i.test(errMsg))
        ) {
          return { checked: false, alive: true };
        }
        if (
          DEAD_SHARE_ERRNOS.has(errno) ||
          (parsed.receiveCode !== "" && errno === MISSING_CODE_ERRNO) ||
          /已取消|已过期|不存在|违规/i.test(errMsg)
        ) {
          return {
            checked: true,
            alive: false,
            errorCode: errno || "SHARE_UNAVAILABLE",
            reason: errMsg || "分享不可用"
          };
        }
        return { checked: false, alive: true };
      }

      const list = payload.data?.list ?? [];
      if (list.length === 0) {
        return {
          checked: true,
          alive: false,
          errorCode: "EMPTY_SHARE",
          reason: "分享目录为空"
        };
      }

      const shareTitle =
        payload.data?.shareinfo?.share_title?.trim() || list[0]?.n?.trim() || undefined;
      const fileNames = list.map((item) => item.n?.trim() ?? "").filter(Boolean).slice(0, 20);
      const hasUnmeasuredFolder = list.some(
        (item) =>
          (!item.fid || String(item.fid) === "0") &&
          Boolean(item.cid && String(item.cid) !== "0") &&
          !(typeof item.s === "number" && item.s > 0)
      );
      const isTruncated =
        typeof payload.data?.count === "number" && payload.data.count > list.length;

      let totalSizeBytes: number | undefined;
      if (!hasUnmeasuredFolder && !isTruncated) {
        const sum = list.reduce(
          (acc, item) => acc + (typeof item.s === "number" && item.s > 0 ? item.s : 0),
          0
        );
        if (sum > 0) totalSizeBytes = sum;
      }

      return {
        checked: true,
        alive: true,
        shareTitle,
        totalSizeBytes,
        fileCount: typeof payload.data?.count === "number" ? payload.data.count : list.length,
        fileNames
      };
    } catch {
      // Fail-open on network/timeout errors so transient issues never discard valid candidates
      return { checked: false, alive: true };
    }
  }

  async inspectShareLinks(
    targets: ReadonlyArray<{ shareUrl: string; extractCode?: string }>,
    concurrency = 4
  ): Promise<Map<string, Pan115ShareInspectResult>> {
    const out = new Map<string, Pan115ShareInspectResult>();
    if (targets.length === 0) return out;
    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (!cookie) return out;

    for (let i = 0; i < targets.length; i += concurrency) {
      const batch = targets.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (t) => {
          const info = await this.inspectShareLink(t.shareUrl, t.extractCode, 4000, cookie);
          return [t.shareUrl, info] as const;
        })
      );
      for (const [url, info] of results) {
        out.set(url, info);
      }
    }
    return out;
  }

  async saveShareLink(request: Pan115ShareSaveRequest): Promise<Pan115ShareSaveResult> {
    const targetCid = (request.targetCid ?? this.defaultCid).trim() || "0";
    const parsed = parsePan115ShareUrl(request.shareUrl, request.extractCode);

    if (!parsed) {
      return {
        ok: false,
        channel: "115",
        shareCode: "",
        targetCid,
        receivedCount: 0,
        itemNames: [],
        errorCode: "INVALID_SHARE_URL",
        message: `无效的 115 分享链接：${request.shareUrl.slice(0, 64)}（仅支持 115.com/s/...、115cdn.com/s/...、anxia.com/s/...）。`
      };
    }

    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (!cookie) {
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        receivedCount: 0,
        itemNames: [],
        errorCode: "MISSING_CREDENTIALS",
        message: "转存 115 分享链接需要扫码登录凭证（PAN115_COOKIE），当前系统钥匙串尚未配置。",
        reauthGuidance:
          "请先调用 start_115_qr_login，在自动打开的本机二维码网页中用手机 115 App 扫码确认登录。"
      };
    }

    // Step 1: Paginate /share/snap up to SHARE_SNAP_MAX_PAGES (500 top-level items)
    const collectedItems: Pan115ShareSnapItem[] = [];
    let shareTitle: string | undefined;
    let reportedTotalCount = 0;

    for (let pageIndex = 0; pageIndex < SHARE_SNAP_MAX_PAGES; pageIndex += 1) {
      const offset = pageIndex * SHARE_SNAP_PAGE_LIMIT;
      const snapUrl = new URL(`${this.webApiBaseUrl}/share/snap`);
      snapUrl.searchParams.set("share_code", parsed.shareCode);
      snapUrl.searchParams.set("receive_code", parsed.receiveCode);
      snapUrl.searchParams.set("offset", String(offset));
      snapUrl.searchParams.set("limit", String(SHARE_SNAP_PAGE_LIMIT));
      snapUrl.searchParams.set("cid", "0");

      assertSafeOutboundUrl(snapUrl.toString(), {
        allowedHostSuffixes: ["webapi.115.com", "115.com"]
      });

      const snapRes = await this.fetchImpl(snapUrl.toString(), {
        method: "GET",
        headers: {
          Cookie: cookie,
          "User-Agent": DEFAULT_WEB_USER_AGENT,
          Referer: "https://115.com/",
          Accept: "application/json"
        }
      });

      const snapParsed = await parseJsonBody<Pan115ShareSnapResponse>(snapRes);
      if (!snapParsed.ok || !snapParsed.data) {
        const expired = looksLikeCookieAuthExpired(
          String(snapRes.status),
          snapParsed.rawPreview,
          snapRes.status
        );
        return {
          ok: false,
          channel: "115",
          shareCode: parsed.shareCode,
          targetCid,
          receivedCount: 0,
          itemNames: [],
          errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
          message: `读取 115 分享列表返回非 JSON 响应（HTTP ${snapRes.status}），登录会话可能已失效。`,
          reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115。"
        };
      }

      const snapPayload = snapParsed.data;
      const snapCode = String(snapPayload.errno ?? (snapRes.ok ? "" : snapRes.status));
      const snapMsg = snapPayload.error ?? `HTTP ${snapRes.status}`;

      if (looksLikeCookieAuthExpired(snapCode, snapMsg, snapRes.status)) {
        return {
          ok: false,
          channel: "115",
          shareCode: parsed.shareCode,
          targetCid,
          receivedCount: 0,
          itemNames: [],
          errorCode: "COOKIE_EXPIRED",
          message: `115 扫码会话已失效（code=${snapCode}）：${snapMsg}`,
          reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115。"
        };
      }

      if (!snapRes.ok || !isPositiveState(snapPayload.state)) {
        return {
          ok: false,
          channel: "115",
          shareCode: parsed.shareCode,
          targetCid,
          receivedCount: 0,
          itemNames: [],
          errorCode: snapCode || "SHARE_SNAP_FAILED",
          message: `读取 115 分享内容失败（code=${snapCode || "unknown"}）：${snapMsg}（请确认链接未失效且访问码正确）。`
        };
      }

      if (!shareTitle && snapPayload.data?.shareinfo?.share_title?.trim()) {
        shareTitle = snapPayload.data.shareinfo.share_title.trim();
      }
      if (typeof snapPayload.data?.count === "number") {
        reportedTotalCount = snapPayload.data.count;
      }

      const pageItems = snapPayload.data?.list ?? [];
      collectedItems.push(...pageItems);

      if (
        pageItems.length < SHARE_SNAP_PAGE_LIMIT ||
        (reportedTotalCount > 0 && collectedItems.length >= reportedTotalCount)
      ) {
        break;
      }
    }

    const fileIds = collectedItems.map(normalize115ItemId).filter((id) => id.length > 0);
    const itemNames = collectedItems
      .map((item) => item.n?.trim() ?? "")
      .filter(Boolean)
      .slice(0, 10);

    if (!shareTitle) {
      shareTitle = itemNames[0];
    }

    if (fileIds.length === 0) {
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        shareTitle,
        receivedCount: 0,
        itemNames: [],
        errorCode: "EMPTY_SHARE",
        message: "该 115 分享链接下未发现可转存的文件或目录（可能已取消分享或清空）。"
      };
    }

    // Step 2: Receive share items into user's 115 drive
    const receiveEndpoint = `${this.webApiBaseUrl}/share/receive`;
    assertSafeOutboundUrl(receiveEndpoint, {
      allowedHostSuffixes: ["webapi.115.com", "115.com"]
    });

    const form = new URLSearchParams();
    form.set("share_code", parsed.shareCode);
    form.set("receive_code", parsed.receiveCode);
    form.set("file_id", fileIds.join(","));
    form.set("cid", targetCid);

    const receiveRes = await this.fetchImpl(receiveEndpoint, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Referer: "https://115.com/",
        Accept: "application/json"
      },
      body: form.toString()
    });

    const receiveParsed = await parseJsonBody<Pan115ShareReceiveResponse>(receiveRes);
    if (!receiveParsed.ok || !receiveParsed.data) {
      const expired = looksLikeCookieAuthExpired(
        String(receiveRes.status),
        receiveParsed.rawPreview,
        receiveRes.status
      );
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        shareTitle,
        receivedCount: 0,
        itemNames,
        errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
        message: `115 分享转存接口返回非 JSON 响应（HTTP ${receiveRes.status}），无法确认转存是否成功。`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115 后重试。"
      };
    }

    const receivePayload = receiveParsed.data;
    const receiveCode = String(receivePayload.errno ?? (receiveRes.ok ? "" : receiveRes.status));
    const receiveMsg = receivePayload.error ?? receivePayload.message ?? `HTTP ${receiveRes.status}`;

    if (looksLikeCookieAuthExpired(receiveCode, receiveMsg, receiveRes.status)) {
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        shareTitle,
        receivedCount: 0,
        itemNames,
        errorCode: "COOKIE_EXPIRED",
        message: `115 扫码会话已失效（code=${receiveCode}）：${receiveMsg}`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录 115。"
      };
    }

    if (!receiveRes.ok || !isPositiveState(receivePayload.state)) {
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        shareTitle,
        receivedCount: 0,
        itemNames,
        errorCode: receiveCode || "SHARE_RECEIVE_FAILED",
        message: `115 分享转存失败（code=${receiveCode || "unknown"}）：${receiveMsg}`
      };
    }

    const truncatedNotice =
      reportedTotalCount > fileIds.length
        ? `（注意：分享根目录共 ${reportedTotalCount} 项，本次仅转存前 ${fileIds.length} 项）`
        : "";

    return {
      ok: true,
      channel: "115",
      shareCode: parsed.shareCode,
      targetCid,
      shareTitle,
      receivedCount: fileIds.length,
      itemNames,
      message: `已成功将 115 分享${shareTitle ? `「${shareTitle}」` : ""}（共 ${fileIds.length} 个顶级项目）转存至目录 cid=${targetCid}${truncatedNotice}。`
    };
  }

  private async listOfflineTasksViaOpenApi(
    safePage: number,
    accessToken: string,
    refreshToken?: string,
    allowRefresh = true
  ): Promise<Pan115OfflineTaskListResult> {
    const endpoint = `${this.apiBaseUrl}/open/offline/get_task_list?page=${safePage}`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["proapi.115.com", "open.115.com"]
    });

    const res = await this.fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      }
    });

    const parsed = await parseJsonBody<Pan115TaskListResponse>(res);
    const payload = parsed.data ?? {};
    const rawCode = String(payload.code ?? payload.errno ?? (res.ok ? "" : res.status));

    if (rawCode === PAN115_AUTH_EXPIRED_CODE || res.status === 401) {
      if (allowRefresh && refreshToken) {
        const refreshed = await this.tryRefreshOpenApiToken(refreshToken);
        if (refreshed) {
          return this.listOfflineTasksViaOpenApi(safePage, refreshed, refreshToken, false);
        }
      }
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        tasks: [],
        totalCount: 0,
        errorCode: PAN115_AUTH_EXPIRED_CODE,
        message: `115 授权已失效（code=${PAN115_AUTH_EXPIRED_CODE}）：${payload.message ?? payload.error ?? "access_token invalid or expired"}`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码授权，或访问 https://115.com/?mode=device_manage 检查设备数量。"
      };
    }

    if (!parsed.ok) {
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        tasks: [],
        totalCount: 0,
        errorCode: "INVALID_RESPONSE",
        message: `查询 115 离线任务返回非 JSON 响应（HTTP ${res.status}）。`
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      return {
        ok: false,
        channel: "115",
        authMode: "openapi",
        tasks: [],
        totalCount: 0,
        errorCode: rawCode || "LIST_TASKS_FAILED",
        message: `查询 115 离线任务失败（code=${rawCode}）：${payload.message ?? payload.error ?? `HTTP ${res.status}`}`
      };
    }

    const rawTasks = payload.data?.tasks ?? payload.tasks ?? [];
    const tasks: Pan115OfflineTaskItem[] = rawTasks.slice(0, 20).map((t) => ({
      infoHash: t.info_hash ?? "",
      name: t.name ?? "(未命名任务)",
      sizeBytes: typeof t.size === "number" ? t.size : undefined,
      status: typeof t.status === "number" ? t.status : 0,
      statusLabel: mapOfflineStatusLabel(typeof t.status === "number" ? t.status : 0),
      percentDone: typeof t.percentDone === "number" ? Math.round(t.percentDone) : 0,
      fileId: t.file_id
    }));

    return {
      ok: true,
      channel: "115",
      authMode: "openapi",
      tasks,
      totalCount: payload.data?.count ?? payload.count ?? tasks.length,
      message: `获取到 ${tasks.length} 条 115 离线任务（第 ${safePage} 页）。`
    };
  }

  async listOfflineTasks(page = 1): Promise<Pan115OfflineTaskListResult> {
    const safePage = Math.max(1, Math.min(20, Math.floor(page)));
    const accessToken = await this.options.secretStore.getSecret("PAN115_ACCESS_TOKEN");
    const refreshToken = await this.options.secretStore.getSecret("PAN115_REFRESH_TOKEN");

    if (accessToken) {
      return this.listOfflineTasksViaOpenApi(safePage, accessToken, refreshToken, true);
    }

    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (!cookie) {
      return {
        ok: false,
        channel: "115",
        tasks: [],
        totalCount: 0,
        errorCode: "MISSING_CREDENTIALS",
        message: "系统钥匙串中尚未配置 115 凭证，无法查询离线任务。",
        reauthGuidance: "请先调用 start_115_qr_login 扫码登录 115。"
      };
    }

    const uid = extractUidFrom115Cookie(cookie);
    if (!uid) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        tasks: [],
        totalCount: 0,
        errorCode: "INVALID_COOKIE",
        message: "PAN115_COOKIE 缺少有效 UID，请重新扫码登录 115。",
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录。"
      };
    }

    let space: { sign: string; time: number };
    try {
      space = await this.fetchWebOfflineSpace(cookie);
    } catch (err) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        tasks: [],
        totalCount: 0,
        errorCode: "COOKIE_EXPIRED",
        message: redactString(`115 Cookie 会话校验失败：${(err as Error).message}`),
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录。"
      };
    }

    const endpoint = `${this.webBaseUrl}/web/lixian/?ct=lixian&ac=task_lists`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["115.com", "webapi.115.com"]
    });

    const form = new URLSearchParams();
    form.set("uid", uid);
    form.set("sign", space.sign);
    form.set("time", String(space.time));
    form.set("page", String(safePage));

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Referer: "https://115.com/",
        Accept: "application/json"
      },
      body: form.toString()
    });

    const parsed = await parseJsonBody<Pan115TaskListResponse>(res);
    if (!parsed.ok || !parsed.data) {
      const expired = looksLikeCookieAuthExpired(String(res.status), parsed.rawPreview, res.status);
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        tasks: [],
        totalCount: 0,
        errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
        message: `查询 115 离线任务返回非 JSON 响应（HTTP ${res.status}），登录会话可能已失效。`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录。"
      };
    }

    const payload = parsed.data;
    const rawCode = String(payload.errno ?? payload.code ?? (res.ok ? "" : res.status));
    const rawMsg = payload.error_msg ?? payload.message ?? payload.error ?? `HTTP ${res.status}`;
    if (looksLikeCookieAuthExpired(rawCode, rawMsg, res.status)) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        tasks: [],
        totalCount: 0,
        errorCode: "COOKIE_EXPIRED",
        message: `115 扫码会话已失效（code=${rawCode}）：${rawMsg}`,
        reauthGuidance: "请调用 start_115_qr_login 重新扫码登录。"
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      return {
        ok: false,
        channel: "115",
        authMode: "cookie",
        tasks: [],
        totalCount: 0,
        errorCode: rawCode || "LIST_TASKS_FAILED",
        message: `查询 115 离线任务失败（code=${rawCode}）：${rawMsg}`
      };
    }

    const rawTasks = payload.tasks ?? payload.data?.tasks ?? [];
    const tasks: Pan115OfflineTaskItem[] = rawTasks.slice(0, 20).map((t) => ({
      infoHash: t.info_hash ?? "",
      name: t.name ?? "(未命名任务)",
      sizeBytes: typeof t.size === "number" ? t.size : undefined,
      status: typeof t.status === "number" ? t.status : 0,
      statusLabel: mapOfflineStatusLabel(typeof t.status === "number" ? t.status : 0),
      percentDone: typeof t.percentDone === "number" ? Math.round(t.percentDone) : 0,
      fileId: t.file_id
    }));

    return {
      ok: true,
      channel: "115",
      authMode: "cookie",
      tasks,
      totalCount: payload.count ?? payload.data?.count ?? tasks.length,
      message: `获取到 ${tasks.length} 条 115 离线任务（第 ${safePage} 页）。`
    };
  }
}
