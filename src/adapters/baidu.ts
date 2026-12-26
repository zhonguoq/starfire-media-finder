import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { SecretStore } from "../security/keychain.js";
import type { FetchLike } from "../metadata/tmdb.js";
import type {
  BaiduTransferBatchPlan,
  BaiduTransferRequest,
  BaiduTransferResult
} from "../types.js";

export const BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER = 500;
export const BAIDU_FREE_MAX_SINGLE_FILE_BYTES = 4 * 1024 ** 3; // 4 GB
export const BAIDU_VIP_MAX_SINGLE_FILE_BYTES = 20 * 1024 ** 3; // 20 GB

const BAIDU_RISK_CONTROL_ERRNOS = new Set([-62, -9, 12, 111, 130, 9019, 31066, 31326]);

export interface BaiduAdapterOptions {
  secretStore: SecretStore;
  defaultTargetPath?: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

export function splitBaiduTransferBatches(
  fsIds: string[],
  batchSize = BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER
): BaiduTransferBatchPlan[] {
  if (fsIds.length === 0) return [];
  const effectiveSize = Math.max(1, batchSize);
  const totalBatches = Math.ceil(fsIds.length / effectiveSize);
  const batches: BaiduTransferBatchPlan[] = [];

  for (let i = 0; i < fsIds.length; i += effectiveSize) {
    const chunk = fsIds.slice(i, i + effectiveSize);
    batches.push({
      batchIndex: batches.length + 1,
      totalBatches,
      fsIds: chunk,
      count: chunk.length
    });
  }
  return batches;
}

export function buildBaiduFallbackCard(
  shareUrl: string,
  extractCode: string | undefined,
  reason: string
): NonNullable<BaiduTransferResult["fallbackCard"]> {
  const copyText = extractCode
    ? `链接: ${shareUrl} 提取码: ${extractCode}`
    : `链接: ${shareUrl}`;
  return {
    shareUrl,
    extractCode,
    copyText,
    reason
  };
}

export class BaiduNetdiskAdapter {
  private readonly defaultTargetPath: string;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;

  constructor(private readonly options: BaiduAdapterOptions) {
    this.defaultTargetPath = options.defaultTargetPath ?? "/StarfireDownloads";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = (options.baseUrl ?? "https://pan.baidu.com").replace(/\/+$/, "");
  }

  async transferShare(request: BaiduTransferRequest): Promise<BaiduTransferResult> {
    const targetPath = (request.targetPath ?? this.defaultTargetPath).trim() || "/StarfireDownloads";
    const warnings: string[] = [];

    try {
      assertSafeOutboundUrl(request.shareUrl, { allowedHostSuffixes: ["pan.baidu.com"] });
    } catch (err) {
      return {
        ok: false,
        degraded: true,
        channel: "baidu",
        targetPath,
        batchesExecuted: 0,
        totalFilesTransferred: 0,
        batchPlan: [],
        warnings,
        message: `非法的百度网盘分享链接：${(err as Error).message}`,
        fallbackCard: buildBaiduFallbackCard(
          request.shareUrl,
          request.extractCode,
          "链接域名未通过 pan.baidu.com 白名单校验"
        )
      };
    }

    const files = request.files ?? [];
    const maxSingleBytes = request.isVip
      ? BAIDU_VIP_MAX_SINGLE_FILE_BYTES
      : BAIDU_FREE_MAX_SINGLE_FILE_BYTES;
    const oversized = files.filter((f) => typeof f.sizeBytes === "number" && f.sizeBytes > maxSingleBytes);
    if (oversized.length > 0) {
      const limitLabel = request.isVip ? "20GB（会员上限）" : "4GB（免费账号上限）";
      warnings.push(
        `检测到 ${oversized.length} 个文件超过单文件分享体积参考上限 ${limitLabel}，实际转存可能受百度配额拦截。`
      );
    }

    const fsIds = files.length > 0 ? files.map((f) => f.fsId) : ["default-share-root"];
    const batchSize = request.isVip ? 3000 : BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER;
    const batchPlan = splitBaiduTransferBatches(fsIds, batchSize);

    if (!request.isVip && fsIds.length > BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER) {
      warnings.push(
        `待转存文件数（${fsIds.length}）超过非会员单次 500 项限制，已自动拆分为 ${batchPlan.length} 批顺序执行。`
      );
    }

    const bduss = await this.options.secretStore.getSecret("BAIDU_BDUSS");
    const stoken = await this.options.secretStore.getSecret("BAIDU_STOKEN");

    if (!bduss || !stoken) {
      const reason =
        "系统钥匙串未配置 BAIDU_BDUSS / BAIDU_STOKEN（百度开放平台 OAuth 不支持通用第三方分享转存，需 Web Cookie 适配）。已降级为手动复制卡片。";
      return {
        ok: false,
        degraded: true,
        channel: "baidu",
        targetPath,
        batchesExecuted: 0,
        totalFilesTransferred: 0,
        batchPlan,
        warnings,
        message: reason,
        fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
      };
    }

    const cookieHeader = `BDUSS=${bduss}; STOKEN=${stoken}`;

    // Step 1: Resolve dynamic bdstoken via Web API
    const tokenEndpoint = `${this.baseUrl}/api/gettemplatevariable?fields=%5B%22bdstoken%22%5D`;
    assertSafeOutboundUrl(tokenEndpoint, { allowedHostSuffixes: ["pan.baidu.com"] });

    const tokenRes = await this.fetchImpl(tokenEndpoint, {
      method: "GET",
      headers: {
        Cookie: cookieHeader,
        Accept: "application/json",
        Referer: "https://pan.baidu.com/disk/home"
      }
    });

    if (tokenRes.status === 403 || tokenRes.status === 429) {
      const reason = `百度网盘接口触发风控或限流（HTTP ${tokenRes.status}），已立即中止并降级为手动复制链接，避免高频重试导致封禁。`;
      return {
        ok: false,
        degraded: true,
        channel: "baidu",
        targetPath,
        batchesExecuted: 0,
        totalFilesTransferred: 0,
        batchPlan,
        warnings,
        message: reason,
        fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
      };
    }

    let bdstoken = "";
    try {
      const tokenPayload = (await tokenRes.json()) as {
        errno?: number;
        result?: { bdstoken?: string };
      };
      if (tokenPayload.errno && BAIDU_RISK_CONTROL_ERRNOS.has(tokenPayload.errno)) {
        const reason = `获取 bdstoken 时触发百度风控/验证码校验（errno=${tokenPayload.errno}），已优雅降级。`;
        return {
          ok: false,
          degraded: true,
          channel: "baidu",
          targetPath,
          batchesExecuted: 0,
          totalFilesTransferred: 0,
          batchPlan,
          warnings,
          message: reason,
          fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
        };
      }
      bdstoken = tokenPayload.result?.bdstoken ?? "";
    } catch {
      // Fallback below if bdstoken missing
    }

    if (!bdstoken) {
      const reason = "无法提取有效 bdstoken（可能 Cookie 已过期或触发滑块人机验证），已优雅降级为复制链接卡片。";
      return {
        ok: false,
        degraded: true,
        channel: "baidu",
        targetPath,
        batchesExecuted: 0,
        totalFilesTransferred: 0,
        batchPlan,
        warnings,
        message: reason,
        fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
      };
    }

    // Step 2: Execute deterministic sequential batches (never retry aggressively on risk control)
    let batchesExecuted = 0;
    let totalFilesTransferred = 0;

    for (const batch of batchPlan) {
      const transferEndpoint = `${this.baseUrl}/share/transfer?bdstoken=${encodeURIComponent(bdstoken)}&web=1&app_id=250528`;
      assertSafeOutboundUrl(transferEndpoint, { allowedHostSuffixes: ["pan.baidu.com"] });

      const body = new URLSearchParams();
      body.set("fsidlist", JSON.stringify(batch.fsIds));
      body.set("path", targetPath);
      body.set("shareUrl", request.shareUrl);
      if (request.extractCode) {
        body.set("pwd", request.extractCode);
      }

      const res = await this.fetchImpl(transferEndpoint, {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: request.shareUrl,
          Accept: "application/json"
        },
        body: body.toString()
      });

      let payload: { errno?: number; show_msg?: string; errmsg?: string; vcode_str?: string } = {};
      try {
        payload = (await res.json()) as typeof payload;
      } catch {
        // Non-JSON captcha HTML page
      }

      const hitCaptchaOrRisk =
        res.status === 403 ||
        res.status === 429 ||
        Boolean(payload.vcode_str) ||
        (typeof payload.errno === "number" && BAIDU_RISK_CONTROL_ERRNOS.has(payload.errno));

      if (hitCaptchaOrRisk) {
        const reason = `第 ${batch.batchIndex}/${batch.totalBatches} 批转存触发百度验证码/风控拦截（errno=${payload.errno ?? res.status}），已立即中止且不重试，请直接复制下方链接与提取码在浏览器完成转存。`;
        return {
          ok: false,
          degraded: true,
          channel: "baidu",
          targetPath,
          batchesExecuted,
          totalFilesTransferred,
          batchPlan,
          warnings,
          message: reason,
          fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
        };
      }

      if (!res.ok || (payload.errno !== undefined && payload.errno !== 0)) {
        const reason = `第 ${batch.batchIndex}/${batch.totalBatches} 批转存失败（errno=${payload.errno ?? res.status}：${payload.show_msg ?? payload.errmsg ?? "unknown error"}），已降级提供原始链接。`;
        return {
          ok: false,
          degraded: true,
          channel: "baidu",
          targetPath,
          batchesExecuted,
          totalFilesTransferred,
          batchPlan,
          warnings,
          message: reason,
          fallbackCard: buildBaiduFallbackCard(request.shareUrl, request.extractCode, reason)
        };
      }

      batchesExecuted += 1;
      totalFilesTransferred += batch.count;
    }

    return {
      ok: true,
      degraded: false,
      channel: "baidu",
      targetPath,
      batchesExecuted,
      totalFilesTransferred,
      batchPlan,
      warnings,
      message: `已成功分 ${batchesExecuted} 批将 ${totalFilesTransferred} 个文件转存至百度网盘目录 ${targetPath}。`
    };
  }
}
