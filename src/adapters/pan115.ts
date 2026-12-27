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
import { isEpisodeInTargetRange, parseSeriesInfo } from "../search/series.js";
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
  fileListTruncated?: boolean;
  errorCode?: string;
  reason?: string;
}

export interface Pan115FolderEntry {
  cid: string;
  name: string;
}

export interface Pan115FolderEnsureResult {
  ok: boolean;
  targetCid: string;
  normalizedPath: string;
  createdSegments: string[];
  reusedSegments: string[];
  errorCode?: string;
  message: string;
  reauthGuidance?: string;
}

export interface Pan115SeasonPackItemInput {
  label?: string;
  candidateIndex?: number;
  url: string;
  extractCode?: string;
}

export interface Pan115SeasonPackItemResult {
  candidateIndex?: number;
  label?: string;
  kind: "share" | "offline" | "invalid";
  ok: boolean;
  receivedCount: number;
  skippedCount?: number;
  skippedNoMatch?: boolean;
  filteredByEpisodeRange?: boolean;
  itemNames?: string[];
  errorCode?: string;
  message: string;
}

export interface Pan115SeasonPackSaveRequest {
  folderPath: string;
  baseCid?: string;
  targetCidOverride?: string;
  segmentAliases?: string[][];
  episodeFrom?: number;
  episodeTo?: number;
  items: Pan115SeasonPackItemInput[];
  confirmedManualReview?: boolean;
}

export interface Pan115SeasonPackSaveResult {
  ok: boolean;
  partialSuccess: boolean;
  channel: "115";
  targetCid: string;
  folderPath: string;
  reusedExistingCid?: boolean;
  staleCidForgotten?: string;
  createdSegments: string[];
  reusedSegments: string[];
  succeededCount: number;
  failedCount: number;
  itemResults: Pan115SeasonPackItemResult[];
  errorCode?: string;
  message: string;
  reauthGuidance?: string;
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

interface Pan115FilesListResponse {
  state?: boolean | number;
  errno?: number | string;
  errNo?: number | string;
  code?: number | string;
  error?: string;
  error_msg?: string;
  message?: string;
  count?: number;
  data?: Array<{
    fid?: string | number;
    cid?: string | number;
    n?: string;
  }>;
}

interface Pan115FileAddResponse {
  state?: boolean | number;
  errno?: number | string;
  errNo?: number | string;
  code?: number | string;
  error?: string;
  error_msg?: string;
  message?: string;
  cid?: string | number;
  file_id?: string | number;
}

export function sanitize115FolderName(raw: string): string {
  const withoutControls = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? " " : ch)).join("");
  const cleaned = withoutControls
    .replace(/[/\\:*?"<>|]/g, " ")
    .replace(/\.\.+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 100)
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "";
  }
  return cleaned;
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
        fileNames,
        fileListTruncated: isTruncated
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

  private async fetchShareSnapAllPages(
    shareCode: string,
    receiveCode: string,
    snapCid: string,
    cookie: string
  ): Promise<
    | {
        ok: true;
        items: Pan115ShareSnapItem[];
        shareTitle?: string;
        reportedTotalCount: number;
      }
    | {
        ok: false;
        errorCode: string;
        message: string;
        reauthGuidance?: string;
      }
  > {
    const collectedItems: Pan115ShareSnapItem[] = [];
    let shareTitle: string | undefined;
    let reportedTotalCount = 0;

    for (let pageIndex = 0; pageIndex < SHARE_SNAP_MAX_PAGES; pageIndex += 1) {
      const offset = pageIndex * SHARE_SNAP_PAGE_LIMIT;
      const snapUrl = new URL(`${this.webApiBaseUrl}/share/snap`);
      snapUrl.searchParams.set("share_code", shareCode);
      snapUrl.searchParams.set("receive_code", receiveCode);
      snapUrl.searchParams.set("offset", String(offset));
      snapUrl.searchParams.set("limit", String(SHARE_SNAP_PAGE_LIMIT));
      snapUrl.searchParams.set("cid", snapCid);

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
          errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
          message: `读取 115 分享列表返回非 JSON 响应（HTTP ${snapRes.status}），登录会话可能已失效。`,
          reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
        };
      }

      const snapPayload = snapParsed.data;
      const snapCode = String(snapPayload.errno ?? (snapRes.ok ? "" : snapRes.status));
      const snapMsg = snapPayload.error ?? `HTTP ${snapRes.status}`;

      if (looksLikeCookieAuthExpired(snapCode, snapMsg, snapRes.status)) {
        return {
          ok: false,
          errorCode: "COOKIE_EXPIRED",
          message: `115 扫码会话已失效（code=${snapCode}）：${snapMsg}`,
          reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
        };
      }

      if (!snapRes.ok || !isPositiveState(snapPayload.state)) {
        return {
          ok: false,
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

    return { ok: true, items: collectedItems, shareTitle, reportedTotalCount };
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
        reauthGuidance: "请使用返回的 115 二维码网页链接扫码登录后重试。"
      };
    }

    // Step 1: Paginate /share/snap at root cid=0
    const rootSnap = await this.fetchShareSnapAllPages(
      parsed.shareCode,
      parsed.receiveCode,
      "0",
      cookie
    );
    if (!rootSnap.ok) {
      return {
        ok: false,
        channel: "115",
        shareCode: parsed.shareCode,
        targetCid,
        receivedCount: 0,
        itemNames: [],
        errorCode: rootSnap.errorCode,
        message: rootSnap.message,
        reauthGuidance: rootSnap.reauthGuidance
      };
    }

    let itemsToReceive = rootSnap.items;
    let shareTitle = rootSnap.shareTitle;
    let reportedTotalCount = rootSnap.reportedTotalCount;
    let filteredByEpisodeRange = false;
    let skippedCount = 0;
    let episodeFilterNote = "";

    // Optional selective episode filtering (including safe 1-level wrapper-folder descent)
    const hasEpFilter = request.episodeFrom !== undefined || request.episodeTo !== undefined;
    if (hasEpFilter && rootSnap.items.length > 0) {
      let candidateItems = rootSnap.items;
      const singleRoot = rootSnap.items.length === 1 ? rootSnap.items[0] : undefined;
      const singleIsFolder =
        singleRoot &&
        (!singleRoot.fid || String(singleRoot.fid) === "0") &&
        Boolean(singleRoot.cid && String(singleRoot.cid) !== "0");

      if (singleIsFolder && singleRoot?.cid) {
        const innerSnap = await this.fetchShareSnapAllPages(
          parsed.shareCode,
          parsed.receiveCode,
          String(singleRoot.cid).trim(),
          cookie
        );
        if (!innerSnap.ok) {
          if (innerSnap.errorCode === "COOKIE_EXPIRED" || innerSnap.errorCode === "INVALID_RESPONSE") {
            return {
              ok: false,
              channel: "115",
              shareCode: parsed.shareCode,
              targetCid,
              shareTitle: shareTitle ?? singleRoot.n?.trim(),
              receivedCount: 0,
              itemNames: [],
              errorCode: innerSnap.errorCode,
              message: innerSnap.message,
              reauthGuidance: innerSnap.reauthGuidance
            };
          }
        } else if (innerSnap.items.length > 0) {
          candidateItems = innerSnap.items;
          if (!shareTitle && singleRoot.n?.trim()) shareTitle = singleRoot.n.trim();
          reportedTotalCount = innerSnap.reportedTotalCount;
        }
      }

      const annotated = candidateItems.map((item) => ({
        item,
        episodes: parseSeriesInfo(item.n ?? "").episodes
      }));
      const epAnnotatedCount = annotated.filter((a) => a.episodes.length > 0).length;

      if (epAnnotatedCount >= 2 || (epAnnotatedCount === 1 && candidateItems.length === 1)) {
        const matched = annotated
          .filter(
            (a) =>
              a.episodes.length > 0 &&
              a.episodes.some((ep) => isEpisodeInTargetRange(ep, request.episodeFrom, request.episodeTo))
          )
          .map((a) => a.item);

        if (matched.length === 0) {
          const itemNamesPreview = candidateItems
            .map((item) => item.n?.trim() ?? "")
            .filter(Boolean)
            .slice(0, 10);
          return {
            ok: false,
            channel: "115",
            shareCode: parsed.shareCode,
            targetCid,
            shareTitle: shareTitle ?? itemNamesPreview[0],
            receivedCount: 0,
            skippedCount: candidateItems.length,
            filteredByEpisodeRange: true,
            itemNames: itemNamesPreview,
            errorCode: "NO_MATCHING_EPISODES",
            message: "该 115 分享内仅包含范围外的旧集数，未发现符合指定区间的新集数，已跳过以避免重复转存。"
          };
        }

        if (matched.length < candidateItems.length) {
          itemsToReceive = matched;
          filteredByEpisodeRange = true;
          skippedCount = candidateItems.length - matched.length;
          episodeFilterNote = `（已按集数筛选：仅转存 ${matched.length} 个新文件，跳过 ${skippedCount} 个范围外文件）`;
        } else if (singleIsFolder) {
          itemsToReceive = matched;
        }
      } else {
        episodeFilterNote = "（分享内容未按单集命名，已安全全量转存）";
      }
    }

    const fileIds = itemsToReceive.map(normalize115ItemId).filter((id) => id.length > 0);
    const itemNames = itemsToReceive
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
      reportedTotalCount > (filteredByEpisodeRange ? fileIds.length + skippedCount : fileIds.length)
        ? `（注意：分享列表共 ${reportedTotalCount} 项，本次仅检查/转存前 ${filteredByEpisodeRange ? fileIds.length + skippedCount : fileIds.length} 项）`
        : "";

    return {
      ok: true,
      channel: "115",
      shareCode: parsed.shareCode,
      targetCid,
      shareTitle,
      receivedCount: fileIds.length,
      skippedCount: filteredByEpisodeRange ? skippedCount : undefined,
      filteredByEpisodeRange: filteredByEpisodeRange || undefined,
      itemNames,
      message: `已成功将 115 分享${shareTitle ? `「${shareTitle}」` : ""}（共 ${fileIds.length} 个项目）转存至目录 cid=${targetCid}${episodeFilterNote}${truncatedNotice}。`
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

  async listSubfolders(
    parentCid = "0",
    preloadedCookie?: string
  ): Promise<{
    ok: boolean;
    folders: Pan115FolderEntry[];
    errorCode?: string;
    message: string;
    reauthGuidance?: string;
  }> {
    const cookie = preloadedCookie ?? (await this.options.secretStore.getSecret("PAN115_COOKIE"));
    if (!cookie) {
      return {
        ok: false,
        folders: [],
        errorCode: "MISSING_CREDENTIALS",
        message: "管理 115 目录需要扫码登录凭证（PAN115_COOKIE），当前系统钥匙串尚未配置。",
        reauthGuidance: "请使用返回的 115 二维码网页链接扫码登录后重试。"
      };
    }

    const safeParentCid = parentCid.trim() || "0";
    const folders: Pan115FolderEntry[] = [];
    const seenCids = new Set<string>();
    const PAGE_LIMIT = 200;
    const MAX_PAGES = 5;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const offset = page * PAGE_LIMIT;
      const endpoint = new URL(`${this.webApiBaseUrl}/files`);
      endpoint.searchParams.set("aid", "1");
      endpoint.searchParams.set("cid", safeParentCid);
      endpoint.searchParams.set("o", "user_ptime");
      endpoint.searchParams.set("asc", "0");
      endpoint.searchParams.set("offset", String(offset));
      endpoint.searchParams.set("show_dir", "1");
      endpoint.searchParams.set("limit", String(PAGE_LIMIT));
      endpoint.searchParams.set("snap", "0");
      endpoint.searchParams.set("record_open_time", "1");
      endpoint.searchParams.set("format", "json");

      assertSafeOutboundUrl(endpoint.toString(), {
        allowedHostSuffixes: ["webapi.115.com", "115.com"]
      });

      const res = await this.fetchImpl(endpoint.toString(), {
        method: "GET",
        headers: {
          Cookie: cookie,
          "User-Agent": DEFAULT_WEB_USER_AGENT,
          Referer: "https://115.com/",
          Accept: "application/json"
        }
      });

      const parsed = await parseJsonBody<Pan115FilesListResponse>(res);
      if (!parsed.ok || !parsed.data) {
        const expired = looksLikeCookieAuthExpired(String(res.status), parsed.rawPreview, res.status);
        return {
          ok: false,
          folders: [],
          errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
          message: `读取 115 目录列表返回非 JSON 响应（HTTP ${res.status}），登录会话可能已失效。`,
          reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
        };
      }

      const payload = parsed.data;
      const rawCode = String(payload.errno ?? payload.errNo ?? payload.code ?? (res.ok ? "" : res.status));
      const rawMsg = payload.error ?? payload.error_msg ?? payload.message ?? `HTTP ${res.status}`;

      if (looksLikeCookieAuthExpired(rawCode, rawMsg, res.status)) {
        return {
          ok: false,
          folders: [],
          errorCode: "COOKIE_EXPIRED",
          message: `115 扫码会话已失效（code=${rawCode}）：${rawMsg}`,
          reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
        };
      }

      if (!res.ok || !isPositiveState(payload.state)) {
        return {
          ok: false,
          folders: [],
          errorCode: rawCode || "LIST_FOLDERS_FAILED",
          message: `读取 115 目录失败（code=${rawCode || "unknown"}）：${rawMsg}`
        };
      }

      const pageItems = payload.data ?? [];
      for (const item of pageItems) {
        const fid = item.fid !== undefined && item.fid !== null ? String(item.fid).trim() : "";
        const cid = item.cid !== undefined && item.cid !== null ? String(item.cid).trim() : "";
        const name = typeof item.n === "string" ? item.n.trim() : "";
        if ((!fid || fid === "0") && cid && cid !== "0" && name && !seenCids.has(cid)) {
          seenCids.add(cid);
          folders.push({ cid, name });
        }
      }

      if (
        pageItems.length < PAGE_LIMIT ||
        (typeof payload.count === "number" && offset + pageItems.length >= payload.count)
      ) {
        break;
      }
    }

    return {
      ok: true,
      folders,
      message: `已获取目录 cid=${safeParentCid} 下共 ${folders.length} 个子目录。`
    };
  }

  private async createFolder(
    parentCid: string,
    folderName: string,
    cookie: string
  ): Promise<{
    ok: boolean;
    cid?: string;
    duplicate?: boolean;
    errorCode?: string;
    message: string;
    reauthGuidance?: string;
  }> {
    const endpoint = `${this.webApiBaseUrl}/files/add`;
    assertSafeOutboundUrl(endpoint, {
      allowedHostSuffixes: ["webapi.115.com", "115.com"]
    });

    const form = new URLSearchParams();
    form.set("pid", parentCid);
    form.set("cname", folderName);

    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Origin: "https://115.com",
        Referer: "https://115.com/",
        Accept: "application/json"
      },
      body: form.toString()
    });

    const parsed = await parseJsonBody<Pan115FileAddResponse>(res);
    if (!parsed.ok || !parsed.data) {
      const expired = looksLikeCookieAuthExpired(String(res.status), parsed.rawPreview, res.status);
      return {
        ok: false,
        errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
        message: `创建 115 目录「${folderName}」返回非 JSON 响应（HTTP ${res.status}）。`,
        reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
      };
    }

    const payload = parsed.data;
    const rawCode = String(payload.errno ?? payload.errNo ?? payload.code ?? (res.ok ? "" : res.status));
    const rawMsg = payload.error ?? payload.error_msg ?? payload.message ?? `HTTP ${res.status}`;

    if (looksLikeCookieAuthExpired(rawCode, rawMsg, res.status)) {
      return {
        ok: false,
        errorCode: "COOKIE_EXPIRED",
        message: `115 扫码会话已失效（code=${rawCode}）：${rawMsg}`,
        reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      if (rawCode === "20004" || /已存在|exist/i.test(rawMsg)) {
        return {
          ok: false,
          duplicate: true,
          errorCode: rawCode || "20004",
          message: `目录「${folderName}」已存在，将尝试复用现有目录。`
        };
      }
      return {
        ok: false,
        errorCode: rawCode || "CREATE_FOLDER_FAILED",
        message: `创建 115 目录「${folderName}」失败（code=${rawCode || "unknown"}）：${rawMsg}`
      };
    }

    const cid = String(payload.cid ?? payload.file_id ?? "").trim();
    if (!cid || cid === "0") {
      return {
        ok: false,
        errorCode: "INVALID_FOLDER_CID",
        message: `创建 115 目录「${folderName}」成功但未返回有效 cid。`
      };
    }

    return {
      ok: true,
      cid,
      message: `已创建 115 目录「${folderName}」(cid=${cid})。`
    };
  }

  async checkFolderExists(cid: string): Promise<{
    ok: boolean;
    exists: boolean;
    errorCode?: string;
    message: string;
    reauthGuidance?: string;
  }> {
    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (!cookie) {
      return {
        ok: false,
        exists: false,
        errorCode: "MISSING_CREDENTIALS",
        message: "校验 115 目录需要扫码登录凭证（PAN115_COOKIE），当前系统钥匙串尚未配置。",
        reauthGuidance: "请使用返回的 115 二维码网页链接扫码登录后重试。"
      };
    }

    const safeCid = cid.trim();
    if (!/^\d+$/.test(safeCid)) {
      return { ok: true, exists: false, message: `无效的 115 目录 cid：${safeCid}` };
    }

    const endpoint = new URL(`${this.webApiBaseUrl}/files`);
    endpoint.searchParams.set("aid", "1");
    endpoint.searchParams.set("cid", safeCid);
    endpoint.searchParams.set("offset", "0");
    endpoint.searchParams.set("limit", "1");
    endpoint.searchParams.set("show_dir", "1");
    endpoint.searchParams.set("format", "json");

    assertSafeOutboundUrl(endpoint.toString(), {
      allowedHostSuffixes: ["webapi.115.com", "115.com"]
    });

    const res = await this.fetchImpl(endpoint.toString(), {
      method: "GET",
      headers: {
        Cookie: cookie,
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Referer: "https://115.com/",
        Accept: "application/json"
      }
    });

    const parsed = await parseJsonBody<Pan115FilesListResponse>(res);
    if (!parsed.ok || !parsed.data) {
      const expired = looksLikeCookieAuthExpired(String(res.status), parsed.rawPreview, res.status);
      return {
        ok: false,
        exists: false,
        errorCode: expired ? "COOKIE_EXPIRED" : "INVALID_RESPONSE",
        message: `校验 115 目录返回非 JSON 响应（HTTP ${res.status}）。`,
        reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
      };
    }

    const payload = parsed.data;
    const rawCode = String(payload.errno ?? payload.errNo ?? payload.code ?? (res.ok ? "" : res.status));
    const rawMsg = payload.error ?? payload.error_msg ?? payload.message ?? `HTTP ${res.status}`;
    if (looksLikeCookieAuthExpired(rawCode, rawMsg, res.status)) {
      return {
        ok: false,
        exists: false,
        errorCode: "COOKIE_EXPIRED",
        message: `115 扫码会话已失效（code=${rawCode}）：${rawMsg}`,
        reauthGuidance: "请使用返回的 115 二维码网页链接重新扫码登录。"
      };
    }

    if (!res.ok || !isPositiveState(payload.state)) {
      const isExplicitNotFound =
        res.ok &&
        (rawCode === "50038" ||
          rawCode === "50003" ||
          rawCode === "20003" ||
          /不存在|已删除|not\s*exist/i.test(rawMsg));
      if (isExplicitNotFound) {
        return {
          ok: true,
          exists: false,
          message: `目录 cid=${safeCid} 不存在或已删除（code=${rawCode || "unknown"}）。`
        };
      }
      return {
        ok: false,
        exists: false,
        errorCode: rawCode || (res.ok ? "CHECK_FOLDER_FAILED" : `HTTP_${res.status}`),
        message: `校验 115 目录暂时失败（HTTP ${res.status}, code=${rawCode || "unknown"}）：${rawMsg}`
      };
    }

    return { ok: true, exists: true, message: `目录 cid=${safeCid} 存在。` };
  }

  private matchExistingFolder(
    folders: Pan115FolderEntry[],
    segment: string,
    extraAliases: string[] = [],
    allowPrefixVariant = false
  ): Pan115FolderEntry | undefined {
    const exact = folders.find((f) => f.name === segment);
    if (exact) return exact;

    const segLower = segment.toLowerCase();
    const ci = folders.find((f) => f.name.toLowerCase() === segLower);
    if (ci) return ci;

    const aliasCandidates = new Set<string>(
      extraAliases.map((a) => sanitize115FolderName(a).toLowerCase()).filter(Boolean)
    );
    const seasonMatch = segment.match(/^Season\s*0?(\d{1,2})$/i);
    if (seasonMatch?.[1]) {
      const n = Number(seasonMatch[1]);
      const pad = String(n).padStart(2, "0");
      const toZhNum = (num: number): string => {
        const d = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
        if (num >= 1 && num <= 9) return d[num]!;
        if (num === 10) return "十";
        if (num > 10 && num < 20) return `十${d[num - 10]}`;
        if (num === 20) return "二十";
        if (num > 20 && num < 30) return `二十${d[num - 20]}`;
        if (num === 30) return "三十";
        return "";
      };
      const zh = toZhNum(n);
      for (const variant of [
        `season ${pad}`,
        `season ${n}`,
        `season${pad}`,
        `s${pad}`,
        `s${n}`,
        `第${n}季`,
        ...(zh ? [`第${zh}季`] : [])
      ]) {
        aliasCandidates.add(variant);
      }
    }

    for (const f of folders) {
      if (aliasCandidates.has(f.name.toLowerCase())) {
        return f;
      }
    }

    if (allowPrefixVariant) {
      const prefixTargets = [segLower, ...Array.from(aliasCandidates)].filter((p) => p.length >= 2);
      for (const f of folders) {
        const fLower = f.name.toLowerCase();
        for (const p of prefixTargets) {
          if (fLower.startsWith(p) && fLower.length > p.length) {
            const rest = fLower.slice(p.length);
            // Match ONLY year/ID/tag suffixes (e.g. "三体 (2023)", "三体 2023", "三体 [4K]") — never sequels/spin-offs like "三体 动画版" or "Dune Part Two"
            if (/^\s*(?:[（([【{]|(?:19[5-9]\d|20[0-3]\d)\b)/.test(rest)) {
              return f;
            }
          }
        }
      }
    }

    return undefined;
  }

  async ensureFolderPath(
    folderPath: string,
    baseCid?: string,
    options?: { segmentAliases?: string[][] }
  ): Promise<Pan115FolderEnsureResult> {
    const startCid = (baseCid ?? this.defaultCid).trim() || "0";
    const segments = folderPath
      .split("/")
      .map((s) => sanitize115FolderName(s))
      .filter(Boolean)
      .slice(0, 6);

    const normalizedPath = segments.length > 0 ? `/${segments.join("/")}` : "/";

    const cookie = await this.options.secretStore.getSecret("PAN115_COOKIE");
    if (!cookie) {
      return {
        ok: false,
        targetCid: startCid,
        normalizedPath,
        createdSegments: [],
        reusedSegments: [],
        errorCode: "MISSING_CREDENTIALS",
        message: "创建/复用 115 目录需要扫码登录凭证（PAN115_COOKIE），当前系统钥匙串尚未配置。",
        reauthGuidance: "请使用返回的 115 二维码网页链接扫码登录后重试。"
      };
    }

    if (segments.length === 0) {
      return {
        ok: true,
        targetCid: startCid,
        normalizedPath: "/",
        createdSegments: [],
        reusedSegments: [],
        message: `使用基础目录 cid=${startCid}。`
      };
    }

    let currentCid = startCid;
    const createdSegments: string[] = [];
    const reusedSegments: string[] = [];

    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx]!;
      const segAliases = options?.segmentAliases?.[segIdx] ?? [];
      const allowPrefixVariant = segAliases.length > 0 || (segments.length <= 2 && segIdx === 0);

      const listed = await this.listSubfolders(currentCid, cookie);
      if (!listed.ok) {
        return {
          ok: false,
          targetCid: currentCid,
          normalizedPath,
          createdSegments,
          reusedSegments,
          errorCode: listed.errorCode,
          message: listed.message,
          reauthGuidance: listed.reauthGuidance
        };
      }

      const existing = this.matchExistingFolder(listed.folders, seg, segAliases, allowPrefixVariant);

      if (existing) {
        currentCid = existing.cid;
        reusedSegments.push(existing.name);
        continue;
      }

      const created = await this.createFolder(currentCid, seg, cookie);
      if (created.ok && created.cid) {
        currentCid = created.cid;
        createdSegments.push(seg);
        continue;
      }

      if (created.duplicate) {
        const relisted = await this.listSubfolders(currentCid, cookie);
        if (!relisted.ok) {
          return {
            ok: false,
            targetCid: currentCid,
            normalizedPath,
            createdSegments,
            reusedSegments,
            errorCode: relisted.errorCode,
            message: relisted.message,
            reauthGuidance: relisted.reauthGuidance
          };
        }
        const recovered = this.matchExistingFolder(
          relisted.folders,
          seg,
          segAliases,
          allowPrefixVariant
        );
        if (recovered) {
          currentCid = recovered.cid;
          reusedSegments.push(recovered.name);
          continue;
        }
      }

      return {
        ok: false,
        targetCid: currentCid,
        normalizedPath,
        createdSegments,
        reusedSegments,
        errorCode: created.errorCode,
        message: created.message,
        reauthGuidance: created.reauthGuidance
      };
    }

    return {
      ok: true,
      targetCid: currentCid,
      normalizedPath,
      createdSegments,
      reusedSegments,
      message: `已就绪 115 目录 ${normalizedPath} (cid=${currentCid})。`
    };
  }

  async saveSeasonPack(request: Pan115SeasonPackSaveRequest): Promise<Pan115SeasonPackSaveResult> {
    const rawItems = request.items ?? [];
    if (rawItems.length === 0 || rawItems.length > 20) {
      return {
        ok: false,
        partialSuccess: false,
        channel: "115",
        targetCid: (request.baseCid ?? this.defaultCid).trim() || "0",
        folderPath: request.folderPath,
        createdSegments: [],
        reusedSegments: [],
        succeededCount: 0,
        failedCount: rawItems.length === 0 ? 1 : rawItems.length,
        itemResults: [],
        errorCode: "INVALID_INPUT",
        message: "整季打包转存需要 1 到 20 条有效链接。"
      };
    }

    let targetCid = "";
    let resolvedFolderPath = request.folderPath;
    let createdSegments: string[] = [];
    let reusedSegments: string[] = [];
    let reusedExistingCid = false;
    let staleCidForgotten: string | undefined;

    if (request.targetCidOverride && /^\d+$/.test(request.targetCidOverride.trim())) {
      const overrideCid = request.targetCidOverride.trim();
      const existsRes = await this.checkFolderExists(overrideCid);
      if (!existsRes.ok) {
        return {
          ok: false,
          partialSuccess: false,
          channel: "115",
          targetCid: overrideCid,
          folderPath: request.folderPath,
          createdSegments: [],
          reusedSegments: [],
          succeededCount: 0,
          failedCount: rawItems.length,
          itemResults: [],
          errorCode: existsRes.errorCode,
          message: existsRes.message,
          reauthGuidance: existsRes.reauthGuidance
        };
      }
      if (existsRes.exists) {
        targetCid = overrideCid;
        reusedExistingCid = true;
      } else {
        staleCidForgotten = overrideCid;
      }
    }

    if (!targetCid) {
      const folderRes = await this.ensureFolderPath(request.folderPath, request.baseCid, {
        segmentAliases: request.segmentAliases
      });
      if (!folderRes.ok) {
        return {
          ok: false,
          partialSuccess: false,
          channel: "115",
          targetCid: folderRes.targetCid,
          folderPath: folderRes.normalizedPath,
          staleCidForgotten,
          createdSegments: folderRes.createdSegments,
          reusedSegments: folderRes.reusedSegments,
          succeededCount: 0,
          failedCount: rawItems.length,
          itemResults: [],
          errorCode: folderRes.errorCode,
          message: folderRes.message,
          reauthGuidance: folderRes.reauthGuidance
        };
      }
      targetCid = folderRes.targetCid;
      resolvedFolderPath = folderRes.normalizedPath;
      createdSegments = folderRes.createdSegments;
      reusedSegments = folderRes.reusedSegments;
    }
    const itemResults: Pan115SeasonPackItemResult[] = [];
    const shareItems: Pan115SeasonPackItemInput[] = [];
    const offlineItems: Pan115SeasonPackItemInput[] = [];

    for (const item of rawItems) {
      const trimmedUrl = item.url.trim();
      if (isPan115ShareUrl(trimmedUrl)) {
        shareItems.push({ ...item, url: trimmedUrl });
      } else if (isSupportedOfflineUri(trimmedUrl)) {
        offlineItems.push({ ...item, url: trimmedUrl });
      } else {
        itemResults.push({
          candidateIndex: item.candidateIndex,
          label: item.label,
          kind: "invalid",
          ok: false,
          receivedCount: 0,
          errorCode: "UNSUPPORTED_URI",
          message: `不支持的 115 链接协议：${trimmedUrl.slice(0, 48)}`
        });
      }
    }

    let authAbortCode: string | undefined;
    let authAbortMessage: string | undefined;
    let authAbortGuidance: string | undefined;

    for (let i = 0; i < shareItems.length; i += 1) {
      const share = shareItems[i]!;
      if (authAbortCode) {
        itemResults.push({
          candidateIndex: share.candidateIndex,
          label: share.label,
          kind: "share",
          ok: false,
          receivedCount: 0,
          errorCode: authAbortCode,
          message: "因前序 115 授权失效已中止，未执行。"
        });
        continue;
      }

      const res = await this.saveShareLink({
        shareUrl: share.url,
        extractCode: share.extractCode,
        targetCid,
        episodeFrom: request.episodeFrom,
        episodeTo: request.episodeTo
      });
      itemResults.push({
        candidateIndex: share.candidateIndex,
        label: share.label ?? res.shareTitle,
        kind: "share",
        ok: res.ok,
        receivedCount: res.receivedCount,
        skippedCount: res.skippedCount,
        skippedNoMatch: !res.ok && res.errorCode === "NO_MATCHING_EPISODES" ? true : undefined,
        filteredByEpisodeRange: res.filteredByEpisodeRange,
        itemNames: res.itemNames,
        errorCode: res.errorCode,
        message: res.message
      });

      if (
        !res.ok &&
        (res.errorCode === "COOKIE_EXPIRED" ||
          res.errorCode === "MISSING_CREDENTIALS" ||
          res.errorCode === "INVALID_COOKIE")
      ) {
        authAbortCode = res.errorCode;
        authAbortMessage = res.message;
        authAbortGuidance = res.reauthGuidance;
      }
    }

    for (const off of offlineItems) {
      if (authAbortCode) {
        itemResults.push({
          candidateIndex: off.candidateIndex,
          label: off.label,
          kind: "offline",
          ok: false,
          receivedCount: 0,
          errorCode: authAbortCode,
          message: "因前序 115 授权失效已中止，未执行。"
        });
        continue;
      }

      const offlineRes = await this.addOfflineTasks({
        urls: [off.url],
        targetCid,
        confirmedManualReview: request.confirmedManualReview
      });

      itemResults.push({
        candidateIndex: off.candidateIndex,
        label: off.label,
        kind: "offline",
        ok: offlineRes.ok,
        receivedCount: offlineRes.ok ? 1 : 0,
        errorCode: offlineRes.errorCode,
        message: offlineRes.ok ? `已提交离线任务至目录 cid=${targetCid}。` : offlineRes.message
      });

      if (
        !offlineRes.ok &&
        (offlineRes.errorCode === "COOKIE_EXPIRED" ||
          offlineRes.errorCode === "MISSING_CREDENTIALS" ||
          offlineRes.errorCode === "INVALID_COOKIE" ||
          offlineRes.errorCode === PAN115_AUTH_EXPIRED_CODE)
      ) {
        authAbortCode = offlineRes.errorCode;
        authAbortMessage = offlineRes.message;
        authAbortGuidance = offlineRes.reauthGuidance;
      }
    }

    const succeededCount = itemResults.filter((r) => r.ok).length;
    const skippedNoMatchCount = itemResults.filter((r) => r.skippedNoMatch).length;
    const failedCount = itemResults.filter((r) => !r.ok && !r.skippedNoMatch).length;
    const partialSuccess = succeededCount > 0 && failedCount > 0;
    const ok = succeededCount > 0 && failedCount === 0 && !authAbortCode;
    const skipNote =
      skippedNoMatchCount > 0 ? `，另有 ${skippedNoMatchCount} 条旧分享无目标区间新集数已跳过` : "";

    const folderActionNote = reusedExistingCid
      ? "续传复用原目录"
      : createdSegments.length > 0
        ? `新建目录 ${createdSegments.join("/")}`
        : `复用已有目录`;

    const summary = authAbortCode
      ? `目录 ${resolvedFolderPath} (cid=${targetCid}) 处理中检测到 115 授权失效（已成功 ${succeededCount} 项）：${authAbortMessage ?? ""}`
      : ok
        ? `已将 ${succeededCount} 条链接统一转存至 115 目录 ${resolvedFolderPath} (cid=${targetCid}，${folderActionNote}${skipNote})。`
        : succeededCount === 0 && skippedNoMatchCount > 0 && failedCount === 0
          ? `未发现符合指定区间的新集数（已跳过 ${skippedNoMatchCount} 条旧分享）。`
          : `向 115 目录 ${resolvedFolderPath} (cid=${targetCid}) 批量转存完成：成功 ${succeededCount} 项，失败 ${failedCount} 项${skipNote}。`;

    return {
      ok,
      partialSuccess,
      channel: "115",
      targetCid,
      folderPath: resolvedFolderPath,
      reusedExistingCid,
      staleCidForgotten,
      createdSegments,
      reusedSegments,
      succeededCount,
      failedCount,
      itemResults,
      errorCode: authAbortCode ?? (ok ? undefined : "SEASON_PACK_PARTIAL_OR_FAILED"),
      message: summary,
      reauthGuidance: authAbortGuidance
    };
  }
}
