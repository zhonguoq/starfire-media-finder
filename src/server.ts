import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BaiduNetdiskAdapter } from "./adapters/baidu.js";
import { Pan115QrAuthManager, type TunnelStarter } from "./adapters/pan115-auth.js";
import { isPan115ShareUrl, Pan115OfflineAdapter } from "./adapters/pan115.js";
import { loadConfig, type AppConfig } from "./config.js";
import { BangumiClient } from "./metadata/bangumi.js";
import { PluggableNicheProvider } from "./metadata/niche.js";
import { MetadataService } from "./metadata/service.js";
import { TmdbClient, type FetchLike } from "./metadata/tmdb.js";
import { SearchAggregator } from "./search/aggregator.js";
import { DemoFixtureProvider, PanSouProvider, type SearchProvider } from "./search/pansou.js";
import { OsKeychainSecretStore, type SecretStore } from "./security/keychain.js";
import { redactString, redactUnknown } from "./security/redactor.js";
import type { SearchAggregationResult } from "./types.js";
import { createProxyAwareFetch } from "./utils/http.js";
import {
  formatBaiduFallbackMarkdown,
  formatCliMarkdownResults,
  MCP_APP_MIME_TYPE,
  renderResultsCardHtml,
  RESULTS_CARD_RESOURCE_URI
} from "./ui/card-html.js";

export interface MediaFinderServerDeps {
  config?: AppConfig;
  secretStore?: SecretStore;
  fetchImpl?: FetchLike;
  providers?: SearchProvider[];
  openBrowserImpl?: (url: string) => Promise<boolean>;
  startTunnelImpl?: TunnelStarter;
}

export interface MediaFinderRuntime {
  server: McpServer;
  metadataService: MetadataService;
  searchAggregator: SearchAggregator;
  pan115Adapter: Pan115OfflineAdapter;
  pan115AuthManager: Pan115QrAuthManager;
  baiduAdapter: BaiduNetdiskAdapter;
  secretStore: SecretStore;
  config: AppConfig;
}

export function createMediaFinderServer(deps: MediaFinderServerDeps = {}): MediaFinderRuntime {
  const config = deps.config ?? loadConfig();
  const secretStore =
    deps.secretStore ?? new OsKeychainSecretStore({ serviceName: config.keychainServiceName });
  const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch();

  const tmdb = new TmdbClient({
    secretStore,
    fetchImpl,
    cacheTtlMs: config.metadataCacheTtlMs,
    timeoutMs: config.httpTimeoutMs
  });
  const bangumi = new BangumiClient({
    userAgent: config.bangumiUserAgent,
    secretStore,
    fetchImpl,
    cacheTtlMs: config.metadataCacheTtlMs,
    timeoutMs: config.httpTimeoutMs
  });
  const niche = new PluggableNicheProvider({
    enabled: config.enableNicheProvider,
    endpointUrl: config.nicheProviderUrl,
    fetchImpl
  });

  const metadataService = new MetadataService(tmdb, bangumi, niche);

  function buildProvidersFromConfig(cfg: AppConfig): SearchProvider[] {
    if (deps.providers) return deps.providers;
    const configured: SearchProvider[] = [];
    if (cfg.pansouBaseUrl) {
      configured.push(
        new PanSouProvider({
          baseUrl: cfg.pansouBaseUrl,
          fetchImpl,
          timeoutMs: cfg.pansouTimeoutMs
        })
      );
    }
    for (const [idx, customUrl] of cfg.customSearchProviders.entries()) {
      configured.push(
        new PanSouProvider({
          name: `custom-provider-${idx + 1}`,
          baseUrl: customUrl,
          fetchImpl,
          timeoutMs: cfg.pansouTimeoutMs
        })
      );
    }
    return configured.length > 0 ? configured : [new DemoFixtureProvider()];
  }

  function getActiveConfig(): AppConfig {
    return deps.config ?? loadConfig();
  }

  const pan115Adapter = new Pan115OfflineAdapter({
    secretStore,
    defaultCid: config.pan115DefaultCid,
    fetchImpl
  });

  const pan115Inspector = {
    canInspect: () => pan115Adapter.hasCookieSession(),
    inspectBatch: (targets: ReadonlyArray<{ shareUrl: string; extractCode?: string }>) =>
      pan115Adapter.inspectShareLinks(targets)
  };

  const searchAggregator = new SearchAggregator(
    metadataService,
    buildProvidersFromConfig(config),
    pan115Inspector
  );

  const pan115AuthManager = new Pan115QrAuthManager({
    secretStore,
    fetchImpl,
    openBrowserImpl: deps.openBrowserImpl,
    startTunnelImpl: deps.startTunnelImpl
  });

  const baiduAdapter = new BaiduNetdiskAdapter({
    secretStore,
    defaultTargetPath: config.baiduDefaultTargetPath,
    fetchImpl
  });

  let lastSearchResult: SearchAggregationResult | undefined;

  function resolveCachedCandidate(
    candidateIndex?: number,
    candidateId?: string
  ):
    | { ok: true; candidate: SearchAggregationResult["candidates"][number] }
    | { ok: false; error: string } {
    if (!lastSearchResult || lastSearchResult.candidates.length === 0) {
      return {
        ok: false,
        error:
          "当前会话没有可用的最近检索缓存（可能是刚热重载或新开会话）。请直接传入候选链接索引中的 shareUrl/urls，或重新调用 search_media_resources。"
      };
    }

    const found = lastSearchResult.candidates.find(
      (c) =>
        (candidateIndex === undefined || c.index === candidateIndex) &&
        (!candidateId || c.id === candidateId)
    );

    if (!found) {
      if (candidateIndex !== undefined && candidateId) {
        return {
          ok: false,
          error: `候选编号 #${candidateIndex} 与候选 ID \`${candidateId}\` 不匹配（可能来自旧的检索缓存），请重新确认编号或直接传入链接。`
        };
      }
      const refLabel = candidateIndex !== undefined ? `#${candidateIndex}` : `id:${candidateId}`;
      return {
        ok: false,
        error: `未在最近一次检索结果中找到候选 ${refLabel}（当前共有 ${lastSearchResult.candidates.length} 条候选）。`
      };
    }

    return { ok: true, candidate: found };
  }

  const server = new McpServer({
    name: "starfire-media-finder",
    version: "1.0.0"
  });

  // Register MCP App interactive HTML resource (io.modelcontextprotocol/ui)
  server.resource(
    "media-results-card",
    RESULTS_CARD_RESOURCE_URI,
    {
      description: "Interactive MCP App card for media candidates and one-click transfer approvals.",
      mimeType: MCP_APP_MIME_TYPE
    },
    async () => ({
      contents: [
        {
          uri: RESULTS_CARD_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: redactString(renderResultsCardHtml(lastSearchResult))
        }
      ]
    })
  );

  // Tool 1: Natural-language intent parsing & metadata normalization (REQ-01)
  server.tool(
    "resolve_media_metadata",
    "Parse natural-language media query (Chinese/English/anime) and normalize metadata via TMDB or Bangumi.",
    {
      query: z.string().min(1).describe("Natural-language title or description of movie, TV show, or anime."),
      mediaType: z
        .enum(["movie", "tv", "anime", "documentary", "niche", "unknown"])
        .optional()
        .describe("Optional media category override."),
      year: z.number().int().min(1900).max(2035).optional().describe("Optional release year hint."),
      allowNiche: z.boolean().optional().describe("Explicitly request opt-in niche provider if enabled.")
    },
    async (args) => {
      try {
        const resolved = await metadataService.resolve(args.query, {
          mediaType: args.mediaType,
          year: args.year,
          includeNiche: args.allowNiche
        });
        const safePayload = redactUnknown(resolved);
        return {
          content: [
            {
              type: "text",
              text: redactString(JSON.stringify(safePayload, null, 2))
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`Metadata resolution failed: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 2: Multi-source aggregation, dedup, filtering + MCP App UI metadata (REQ-02, REQ-07)
  server.tool(
    "search_media_resources",
    "Normalize media title, query PanSou/multi-source providers, deduplicate & risk-check candidates, and return CLI Markdown + MCP App UI card data.",
    {
      query: z.string().min(1).describe("Natural-language media request."),
      mediaType: z.enum(["movie", "tv", "anime", "documentary", "niche", "unknown"]).optional(),
      year: z.number().int().min(1900).max(2035).optional(),
      season: z.number().int().min(1).max(99).optional(),
      preferredResolution: z.enum(["4K", "1080p", "720p", "REMUX", "HDR"]).optional(),
      sourceFilter: z.array(z.enum(["pan115", "baidu", "magnet", "ed2k", "quark", "other"])).optional(),
      maxResults: z.number().int().min(1).max(30).optional(),
      allowNiche: z.boolean().optional()
    },
    async (args) => {
      try {
        const activeCfg = getActiveConfig();
        const activeAggregator =
          deps.config || deps.providers
            ? searchAggregator
            : new SearchAggregator(metadataService, buildProvidersFromConfig(activeCfg), pan115Inspector);
        const result = await activeAggregator.search(args);
        const safeResult = redactUnknown(result);
        lastSearchResult = safeResult;
        const markdown = redactString(formatCliMarkdownResults(safeResult));

        return {
          content: [
            {
              type: "text",
              text: markdown
            }
          ],
          structuredContent: safeResult as unknown as Record<string, unknown>,
          _meta: {
            ui: {
              resourceUri: RESULTS_CARD_RESOURCE_URI
            }
          }
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`Resource search failed: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 3a: 115 Local & Remote Mobile QR-Code Login Webpage (REQ-11, REQ-12, REQ-13)
  server.tool(
    "start_115_qr_login",
    "Start an ephemeral 115 QR login webpage (localhost 127.0.0.1 by default, or remote mobile HTTPS via ephemeral Quick Tunnel with 2-step save-PNG and 115 scan guidance) so the user can sign in with 115 App and save credentials directly to OS Keychain.",
    {
      mode: z
        .enum(["cookie", "openapi"])
        .optional()
        .describe(
          "Login mode: 'cookie' (default, zero AppID required, supports 115 share transfer + offline download) or 'openapi' (PKCE OAuth requiring PAN115_CLIENT_ID)."
        ),
      app: z
        .enum(["alipaymini", "wechatmini", "tv", "qandroid", "web"])
        .optional()
        .describe(
          "115 client channel for cookie QR login (default 'alipaymini' to avoid kicking out main phone/desktop sessions)."
        ),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe(
          "Access mode: 'local' (default, 127.0.0.1 only) or 'tunnel' (spawns an ephemeral Cloudflare Quick Tunnel HTTPS URL for remote mobile login, auto-destroyed on completion/timeout)."
        ),
      clientId: z
        .string()
        .max(64)
        .optional()
        .describe("Optional 115 Open API AppID (only used when mode='openapi')."),
      openBrowser: z
        .boolean()
        .optional()
        .describe(
          "Automatically open the local QR login page in the default browser (defaults to true for 'local', false for 'tunnel')."
        )
    },
    async (args) => {
      try {
        const snapshot = await pan115AuthManager.startSession({
          mode: args.mode,
          app: args.app,
          remoteAccess: args.remoteAccess,
          clientId: args.clientId,
          openBrowser: args.openBrowser
        });
        const safeSnapshot = redactUnknown(snapshot);
        const isTunnel = safeSnapshot.remoteAccess === "tunnel";
        const lines = isTunnel
          ? [
              `### 📱 115 手机远程登录网页已启动（一次性 HTTPS 临时隧道）`,
              "",
              `- **手机打开网址（HTTPS）**：${safeSnapshot.publicLoginUrl ?? safeSnapshot.loginUrl ?? "(已关闭)"}`,
              `- **本机备用网址**：${safeSnapshot.localLoginUrl ?? "(无)"}`,
              `- **登录模式**：\`${safeSnapshot.mode}\` · 通道 \`${safeSnapshot.app}\``,
              `- **会话有效期至**：${safeSnapshot.expiresAt ?? "5 分钟内"}（登录完成或超时后临时隧道自动销毁）`,
              "",
              "**手机操作步骤**：",
              "1. 用手机浏览器直接点开上方 HTTPS 链接；",
              "2. 点击「① 保存二维码图片」（或直接**长按二维码 → 存储到照片**）；",
              "3. 点击「② 打开 115 扫一扫」→ 右下角相册选刚保存的二维码并点击确认登录；",
              "4. 确认后你电脑上的进程会自动拉取凭证直写 **macOS 系统钥匙串**（全程不经公网隧道或大模型），随后回复我「已登录」即可。"
            ]
          : [
              `### 📱 115 扫码登录页面已启动`,
              "",
              `- **本机登录网址**：${safeSnapshot.loginUrl ?? "(已关闭)"}`,
              `- **浏览器状态**：${safeSnapshot.browserOpened ? "已尝试自动打开浏览器（若未弹出请直接点击上方链接）" : "请手动在浏览器打开上方链接"}`,
              `- **登录模式**：\`${safeSnapshot.mode}\` · 通道 \`${safeSnapshot.app}\``,
              `- **会话有效期至**：${safeSnapshot.expiresAt ?? "5 分钟内"}`,
              "",
              "请用手机 **115 App** 扫描网页中的二维码并确认登录。扫码成功后凭证将**直接存入本机系统钥匙串**（不经过聊天记录或大模型），随后回复我「已扫码」或调用 `check_115_qr_login` 即可确认状态。"
            ];
        return {
          content: [
            {
              type: "text",
              text: redactString(lines.join("\n"))
            }
          ],
          structuredContent: safeSnapshot as unknown as Record<string, unknown>
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`启动 115 扫码登录页面失败：${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 3b: Check 115 QR Login Status (read-only, never returns secrets) (REQ-11)
  server.tool(
    "check_115_qr_login",
    "Check the current status of the localhost 115 QR login session and report Keychain readiness (boolean/masked status only, never secret values).",
    {},
    async () => {
      const qrStatus = redactUnknown(pan115AuthManager.getStatus());
      const secretStatus = await secretStore.getStatus();
      const summary = {
        qrSession: qrStatus,
        keychainReady: {
          cookieConfigured: secretStatus.PAN115_COOKIE.configured,
          openApiConfigured: secretStatus.PAN115_ACCESS_TOKEN.configured
        }
      };
      return {
        content: [
          {
            type: "text",
            text: redactString(JSON.stringify(summary, null, 2))
          }
        ],
        structuredContent: summary as unknown as Record<string, unknown>
      };
    }
  );

  // Tool 3c: 115 Share Link Transfer (REQ-11, REQ-13 — gated by PreToolUse force_ask)
  server.tool(
    "save_115_share_link",
    "Inspect and save a 115 share link (115.com/s/..., 115cdn.com/s/..., anxia.com/s/...) into the user's 115 cloud drive. Accepts either an explicit shareUrl OR candidateIndex/candidateId from the latest search_media_resources result. Write operation gated by explicit approval.",
    {
      shareUrl: z
        .string()
        .url()
        .optional()
        .describe("115 share link URL (115.com/s/..., 115cdn.com/s/..., anxia.com/s/...). Optional if candidateIndex/candidateId is provided."),
      candidateIndex: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("1-based candidate index (#) from the latest search_media_resources result."),
      candidateId: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe("Candidate ID from the latest search_media_resources result."),
      extractCode: z.string().max(16).optional().describe("Optional 4-character 115 share access code."),
      targetCid: z.string().optional().describe("115 destination folder cid (defaults to PAN115_DEFAULT_CID or 0).")
    },
    async (args) => {
      try {
        let shareUrl = args.shareUrl;
        let extractCode = args.extractCode;

        if (!shareUrl && (args.candidateIndex !== undefined || args.candidateId)) {
          const resolved = resolveCachedCandidate(args.candidateIndex, args.candidateId);
          if (!resolved.ok) {
            return {
              isError: true,
              content: [{ type: "text", text: redactString(resolved.error) }]
            };
          }
          if (!isPan115ShareUrl(resolved.candidate.url)) {
            const hint =
              resolved.candidate.sourceType === "magnet" || resolved.candidate.sourceType === "ed2k"
                ? `编号 #${resolved.candidate.index} 是 ${resolved.candidate.sourceType} 离线链接，请改用 add_115_offline_task({ candidateIndex: ${resolved.candidate.index} }) 提交离线下载。`
                : `编号 #${resolved.candidate.index} 不是 115 分享链接（来源：${resolved.candidate.sourceType}），无法调用 save_115_share_link。`;
            return {
              isError: true,
              content: [{ type: "text", text: redactString(hint) }]
            };
          }
          shareUrl = resolved.candidate.url;
          extractCode = extractCode ?? resolved.candidate.extractCode;
        }

        if (!shareUrl) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "请提供 shareUrl，或提供最近检索结果中的 candidateIndex（例如 candidateIndex: 1）。"
              }
            ]
          };
        }

        const result = await pan115Adapter.saveShareLink({
          shareUrl,
          extractCode,
          targetCid: args.targetCid
        });
        const safeResult = redactUnknown(result);
        return {
          isError: !safeResult.ok,
          content: [
            {
              type: "text",
              text: redactString(JSON.stringify(safeResult, null, 2))
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`115 share transfer error: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 3d: 115 Offline Download (Open API or Cookie fallback) (REQ-03, REQ-11, REQ-13 — gated by PreToolUse force_ask)
  server.tool(
    "add_115_offline_task",
    "Submit magnet/ed2k/http(s) URLs to 115 offline download (supports Open API and QR-scanned Cookie session). Accepts either explicit urls OR candidateIndex/candidateId from the latest search_media_resources result. Write operation gated by explicit approval.",
    {
      urls: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe("Offline download URIs to submit to 115. Optional if candidateIndex/candidateId is provided."),
      candidateIndex: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("1-based candidate index (#) from the latest search_media_resources result."),
      candidateId: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe("Candidate ID from the latest search_media_resources result."),
      targetCid: z.string().optional().describe("115 destination folder cid (defaults to PAN115_DEFAULT_CID or 0)."),
      confirmedManualReview: z
        .boolean()
        .optional()
        .describe("Confirm that the user visually verified candidate filename/size/risk before submitting.")
    },
    async (args) => {
      try {
        let urls = args.urls;
        if ((!urls || urls.length === 0) && (args.candidateIndex !== undefined || args.candidateId)) {
          const resolved = resolveCachedCandidate(args.candidateIndex, args.candidateId);
          if (!resolved.ok) {
            return {
              isError: true,
              content: [{ type: "text", text: redactString(resolved.error) }]
            };
          }
          if (isPan115ShareUrl(resolved.candidate.url)) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `编号 #${resolved.candidate.index} 是 115 分享链接，请改用 save_115_share_link({ candidateIndex: ${resolved.candidate.index} }) 直接转存。`
                }
              ]
            };
          }
          if (resolved.candidate.sourceType === "baidu") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `编号 #${resolved.candidate.index} 是百度网盘分享链接，请改用 transfer_to_baidu({ candidateIndex: ${resolved.candidate.index} }) 转存，而非提交 115 离线下载。`
                }
              ]
            };
          }
          if (
            resolved.candidate.sourceType !== "magnet" &&
            resolved.candidate.sourceType !== "ed2k" &&
            resolved.candidate.recommendedChannel !== "115"
          ) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `编号 #${resolved.candidate.index} 来源为 ${resolved.candidate.sourceType}，不是 115 离线下载支持的磁力/电驴/直链资源，请手动在对应网盘打开。`
                }
              ]
            };
          }
          urls = [resolved.candidate.url];
        }

        if (!urls || urls.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "请提供 urls，或提供最近检索结果中的 candidateIndex（例如 candidateIndex: 2）。"
              }
            ]
          };
        }

        const result = await pan115Adapter.addOfflineTasks({
          urls,
          targetCid: args.targetCid,
          confirmedManualReview: args.confirmedManualReview
        });
        const safeResult = redactUnknown(result);
        return {
          isError: !safeResult.ok,
          content: [
            {
              type: "text",
              text: redactString(JSON.stringify(safeResult, null, 2))
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`115 offline task error: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 3e: List 115 Offline Download Tasks (read-only) (REQ-11)
  server.tool(
    "list_115_offline_tasks",
    "List recent 115 offline download tasks and their download progress.",
    {
      page: z.number().int().min(1).max(20).optional().describe("Page number (default 1).")
    },
    async (args) => {
      try {
        const result = await pan115Adapter.listOfflineTasks(args.page ?? 1);
        const safeResult = redactUnknown(result);
        return {
          isError: !safeResult.ok,
          content: [
            {
              type: "text",
              text: redactString(JSON.stringify(safeResult, null, 2))
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`115 task list error: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 4: Baidu Netdisk Share Transfer with 500-file batching & risk fallback (REQ-04, REQ-13 — gated by PreToolUse force_ask)
  server.tool(
    "transfer_to_baidu",
    "Transfer a Baidu Netdisk share link to target folder with auto 500-item batching and graceful fallback on captcha/risk control. Accepts either explicit shareUrl OR candidateIndex/candidateId from the latest search_media_resources result. Write operation gated by explicit approval.",
    {
      shareUrl: z
        .string()
        .url()
        .optional()
        .describe("Baidu Netdisk share URL (https://pan.baidu.com/s/...). Optional if candidateIndex/candidateId is provided."),
      candidateIndex: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("1-based candidate index (#) from the latest search_media_resources result."),
      candidateId: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe("Candidate ID from the latest search_media_resources result."),
      extractCode: z.string().max(16).optional().describe("Optional 4-character share extract code."),
      targetPath: z.string().optional().describe("Destination folder path in Baidu Netdisk."),
      isVip: z.boolean().optional().describe("Whether account is Baidu VIP (raises batch/file-size threshold)."),
      files: z
        .array(
          z.object({
            fsId: z.string().min(1),
            filename: z.string().min(1),
            sizeBytes: z.number().nonnegative().optional()
          })
        )
        .optional()
        .describe("Optional explicit file list for deterministic >500 batch splitting and size checks.")
    },
    async (args) => {
      try {
        let shareUrl = args.shareUrl;
        let extractCode = args.extractCode;

        if (!shareUrl && (args.candidateIndex !== undefined || args.candidateId)) {
          const resolved = resolveCachedCandidate(args.candidateIndex, args.candidateId);
          if (!resolved.ok) {
            return {
              isError: true,
              content: [{ type: "text", text: redactString(resolved.error) }]
            };
          }
          if (resolved.candidate.sourceType !== "baidu") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `编号 #${resolved.candidate.index} 不是百度网盘分享链接（来源：${resolved.candidate.sourceType}）。`
                }
              ]
            };
          }
          shareUrl = resolved.candidate.url;
          extractCode = extractCode ?? resolved.candidate.extractCode;
        }

        if (!shareUrl) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "请提供 shareUrl，或提供最近检索结果中的 candidateIndex（例如 candidateIndex: 2）。"
              }
            ]
          };
        }

        const result = await baiduAdapter.transferShare({
          shareUrl,
          extractCode,
          targetPath: args.targetPath,
          isVip: args.isVip,
          files: args.files
        });
        const safeResult = redactUnknown(result);
        const text = safeResult.degraded
          ? `${formatBaiduFallbackMarkdown(safeResult)}\n\n\`\`\`json\n${JSON.stringify(safeResult, null, 2)}\n\`\`\``
          : JSON.stringify(safeResult, null, 2);

        return {
          isError: !safeResult.ok && !safeResult.degraded,
          content: [
            {
              type: "text",
              text: redactString(text)
            }
          ]
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`Baidu transfer error: ${(err as Error).message}`)
            }
          ]
        };
      }
    }
  );

  // Tool 5: Adapter & Keychain readiness status (boolean/source only — NEVER returns secret values)
  server.tool(
    "check_adapter_status",
    "Inspect which credentials and search providers are configured (reports boolean readiness only, never secret values).",
    {},
    async () => {
      const activeCfg = getActiveConfig();
      const secretStatus = await secretStore.getStatus();
      const summary = {
        keychainService: activeCfg.keychainServiceName,
        credentials: secretStatus,
        providers: {
          pansouConfigured: Boolean(activeCfg.pansouBaseUrl),
          pansouBaseUrl: activeCfg.pansouBaseUrl ?? null,
          usingDemoMode: !activeCfg.pansouBaseUrl && activeCfg.customSearchProviders.length === 0,
          nicheProviderEnabled: config.enableNicheProvider,
          bangumiUserAgent: config.bangumiUserAgent
        },
        pan115Auth: {
          cookieConfigured: secretStatus.PAN115_COOKIE.configured,
          openApiConfigured: secretStatus.PAN115_ACCESS_TOKEN.configured,
          qrLoginSession: pan115AuthManager.getStatus().status
        }
      };
      return {
        content: [
          {
            type: "text",
            text: redactString(JSON.stringify(summary, null, 2))
          }
        ]
      };
    }
  );

  return {
    server,
    metadataService,
    searchAggregator,
    pan115Adapter,
    pan115AuthManager,
    baiduAdapter,
    secretStore,
    config
  };
}
