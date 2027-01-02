import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BaiduNetdiskAdapter } from "./adapters/baidu.js";
import { Pan115QrAuthManager, type TunnelStarter } from "./adapters/pan115-auth.js";
import {
  isPan115ShareUrl,
  PAN115_AUTH_EXPIRED_CODE,
  Pan115OfflineAdapter,
  sanitize115FolderName
} from "./adapters/pan115.js";
import { loadConfig, readRuntimeFileConfig, updateRuntimeFileConfig, type AppConfig } from "./config.js";
import { BangumiClient } from "./metadata/bangumi.js";
import { PluggableNicheProvider } from "./metadata/niche.js";
import { MetadataService } from "./metadata/service.js";
import { TmdbClient, type FetchLike } from "./metadata/tmdb.js";
import { SearchAggregator } from "./search/aggregator.js";
import { assessCandidateRisk, normalizeUrlForDedup } from "./search/filter.js";
import { ManagedPanSouProvider, ManagedPanSouRunner } from "./search/managed-pansou.js";
import { createDirectMagnetProviders } from "./search/magnet-providers.js";
import { DemoFixtureProvider, detectSourceType, PanSouProvider, type SearchProvider } from "./search/pansou.js";
import {
  buildDisplayFolderPath,
  extractSeasonNumberFromFolderPath,
  isEpisodeInTargetRange,
  parseSeriesInfo,
  sanitizeFolderSegment,
  SEASON_SEGMENT_RE,
  SPECIALS_SEGMENT_RE,
  stripTrailingSeasonFolderSegment
} from "./search/series.js";
import {
  entryMatchesSeries,
  inferFolderKind,
  normalizeLookupToken,
  SeriesFolderStore,
  type RememberedSeriesFolder
} from "./storage/series-folders.js";
import { OsKeychainSecretStore, type SecretStore } from "./security/keychain.js";
import { redactString, redactUnknown } from "./security/redactor.js";
import type {
  Pan115QrRemoteAccess,
  Pan115QrStatusSnapshot,
  SearchAggregationResult,
  SeriesFolderKind
} from "./types.js";
import { createProxyAwareFetch } from "./utils/http.js";
import {
  formatBaiduFallbackMarkdown,
  formatCliMarkdownResults,
  formatInlineCode,
  MCP_APP_MIME_TYPE,
  renderResultsCardHtml,
  RESULTS_CARD_RESOURCE_URI
} from "./ui/card-html.js";

export interface MediaFinderServerDeps {
  config?: AppConfig;
  secretStore?: SecretStore;
  fetchImpl?: FetchLike;
  providers?: SearchProvider[];
  managedPanSouRunner?: ManagedPanSouRunner;
  openBrowserImpl?: (url: string) => Promise<boolean>;
  startTunnelImpl?: TunnelStarter;
}

export interface MediaFinderRuntime {
  server: McpServer;
  metadataService: MetadataService;
  searchAggregator: SearchAggregator;
  managedPanSouRunner: ManagedPanSouRunner;
  pan115Adapter: Pan115OfflineAdapter;
  pan115AuthManager: Pan115QrAuthManager;
  baiduAdapter: BaiduNetdiskAdapter;
  seriesFolderStore: SeriesFolderStore;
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

  const managedPanSouRunner =
    deps.managedPanSouRunner ?? new ManagedPanSouRunner({ config, fetchImpl });

  function buildProvidersFromConfig(cfg: AppConfig): SearchProvider[] {
    if (deps.providers) return deps.providers;
    if (cfg.pansouMode === "demo") {
      return [new DemoFixtureProvider()];
    }
    const configured: SearchProvider[] = [];
    if (cfg.pansouMode === "managed") {
      configured.push(
        new ManagedPanSouProvider(managedPanSouRunner, {
          timeoutMs: cfg.pansouTimeoutMs,
          configOverride: cfg
        })
      );
    } else if (cfg.pansouBaseUrl) {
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
    if (cfg.enableDirectMagnetProviders) {
      configured.push(
        ...createDirectMagnetProviders(fetchImpl, Math.min(cfg.httpTimeoutMs, 10_000))
      );
    }
    return configured.length > 0 ? configured : [new DemoFixtureProvider()];
  }

  function getActiveConfig(): AppConfig {
    if (!deps.config) return loadConfig();
    if (!deps.config.dataDir) return deps.config;
    const fileCfg = readRuntimeFileConfig(deps.config.dataDir);
    const mergedCid = fileCfg.pan115DefaultCid ?? deps.config.pan115DefaultCid;
    const mergedConfigured = fileCfg.pan115RootConfigured ?? deps.config.pan115RootConfigured;
    const mergedLabel =
      fileCfg.pan115DefaultFolderLabel ??
      deps.config.pan115DefaultFolderLabel ??
      (mergedCid === "0" ? "/" : undefined);
    return {
      ...deps.config,
      pansouMode: fileCfg.pansouMode ?? deps.config.pansouMode,
      pansouBaseUrl: fileCfg.pansouBaseUrl ?? deps.config.pansouBaseUrl,
      pansouBinaryPath: fileCfg.pansouBinaryPath ?? deps.config.pansouBinaryPath,
      pansouReleaseRepo: fileCfg.pansouReleaseRepo ?? deps.config.pansouReleaseRepo,
      pansouReleaseTag: fileCfg.pansouReleaseTag ?? deps.config.pansouReleaseTag,
      pansouTimeoutMs: fileCfg.pansouTimeoutMs ?? deps.config.pansouTimeoutMs,
      pansouIdleTtlMs: fileCfg.pansouIdleTtlMs ?? deps.config.pansouIdleTtlMs,
      pansouEnabledPlugins: fileCfg.pansouEnabledPlugins ?? deps.config.pansouEnabledPlugins,
      pansouChannels: fileCfg.pansouChannels ?? deps.config.pansouChannels,
      pansouProxy: fileCfg.pansouProxy ?? deps.config.pansouProxy,
      defaultSourceFilter: fileCfg.defaultSourceFilter ?? deps.config.defaultSourceFilter,
      enableDirectMagnetProviders:
        fileCfg.enableDirectMagnetProviders ?? deps.config.enableDirectMagnetProviders,
      customSearchProviders: fileCfg.customSearchProviders ?? deps.config.customSearchProviders,
      pan115DefaultCid: mergedCid,
      pan115RootConfigured: mergedConfigured,
      pan115DefaultFolderLabel: mergedLabel
    };
  }

  const seriesFolderStore = new SeriesFolderStore(config.dataDir);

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

  function is115AuthFailureCode(errorCode?: string): boolean {
    return (
      errorCode === "MISSING_CREDENTIALS" ||
      errorCode === "COOKIE_EXPIRED" ||
      errorCode === "INVALID_COOKIE" ||
      errorCode === PAN115_AUTH_EXPIRED_CODE
    );
  }

  type AutoQrResult =
    | { ok: true; reused: boolean; snapshot: Pan115QrStatusSnapshot }
    | { ok: false; error: string };

  let autoQrInFlight: Promise<AutoQrResult> | null = null;
  let autoQrInFlightRemote: Pan115QrRemoteAccess | null = null;

  async function maybeAutoStart115QrLogin(
    requestedRemoteAccess?: Pan115QrRemoteAccess
  ): Promise<AutoQrResult> {
    const targetRemote = requestedRemoteAccess ?? getActiveConfig().pan115DefaultRemoteAccess;
    const isFreshActive = (snap: Pan115QrStatusSnapshot): boolean => {
      if (!snap.active || (snap.status !== "waiting" && snap.status !== "scanned")) return false;
      if (snap.remoteAccess !== targetRemote) return false;
      if (!(snap.publicLoginUrl || snap.loginUrl)) return false;
      if (snap.expiresAt) {
        const expMs = Date.parse(snap.expiresAt);
        if (Number.isFinite(expMs) && expMs <= Date.now()) return false;
      }
      return true;
    };

    const existing = pan115AuthManager.getStatus();
    if (isFreshActive(existing)) {
      return { ok: true, reused: true, snapshot: redactUnknown(existing) };
    }

    if (autoQrInFlight && autoQrInFlightRemote === targetRemote) {
      return autoQrInFlight;
    }

    const startPromise: Promise<AutoQrResult> = (async () => {
      try {
        const again = pan115AuthManager.getStatus();
        if (isFreshActive(again)) {
          return { ok: true, reused: true, snapshot: redactUnknown(again) };
        }
        const started = await pan115AuthManager.startSession({
          mode: "cookie",
          app: "alipaymini",
          remoteAccess: targetRemote,
          openBrowser: false
        });
        return { ok: true, reused: false, snapshot: redactUnknown(started) };
      } catch (err) {
        return { ok: false, error: redactString((err as Error).message) };
      }
    })();

    autoQrInFlight = startPromise;
    autoQrInFlightRemote = targetRemote;
    try {
      return await startPromise;
    } finally {
      if (autoQrInFlight === startPromise) {
        autoQrInFlight = null;
        autoQrInFlightRemote = null;
      }
    }
  }

  function build115AuthResponse<T extends { ok: boolean; errorCode?: string; message: string }>(
    safeResult: T,
    qrResult: AutoQrResult
  ) {
    if (qrResult.ok) {
      const snap = qrResult.snapshot;
      const loginUrl = snap.publicLoginUrl ?? snap.loginUrl ?? "";
      const modeLabel =
        snap.remoteAccess === "tunnel" ? "手机远程 HTTPS 临时隧道" : "本机二维码网页";
      const header = qrResult.reused
        ? `### 🔐 115 尚未授权或会话已过期（已复用进行中的扫码链接）`
        : `### 🔐 115 尚未授权或会话已过期（已自动生成扫码链接，未弹出浏览器）`;
      const lines = [
        header,
        "",
        `- **原因**：${safeResult.message}`,
        `- **登录链接（${modeLabel}）**：${loginUrl || "(生成失败，请调用 start_115_qr_login)"}`,
        `- **有效期至**：${snap.expiresAt ?? "5 分钟内"}`,
        "",
        "请直接点开上方链接用 **115 App** 扫码确认（凭证将直写系统钥匙串，不经聊天记录）；登录完成后直接回复我重试本次操作即可。",
        "",
        "```json",
        JSON.stringify({ ...safeResult, qrLogin: snap }, null, 2),
        "```"
      ];
      return {
        isError: true,
        content: [{ type: "text" as const, text: redactString(lines.join("\n")) }],
        structuredContent: { ...safeResult, qrLogin: snap } as unknown as Record<string, unknown>
      };
    }

    const fallbackPayload = {
      ...safeResult,
      autoQrError: qrResult.error
    };
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: redactString(
            `${safeResult.message}\n\n（自动生成 115 二维码链接失败：${qrResult.error}；可手动调用 \`start_115_qr_login\`。）\n\n\`\`\`json\n${JSON.stringify(fallbackPayload, null, 2)}\n\`\`\``
          )
        }
      ],
      structuredContent: fallbackPayload as unknown as Record<string, unknown>
    };
  }

  async function maybeRequire115DefaultFolderSetup(
    explicitCidProvided: boolean,
    requestedRemoteAccess?: Pan115QrRemoteAccess,
    allowOpenApiBypass = false
  ) {
    const activeCfg = getActiveConfig();
    if (explicitCidProvided || !activeCfg.dataDir || activeCfg.pan115RootConfigured) {
      return null;
    }

    // Open API-only users can submit offline downloads without a Cookie session for listSubfolders
    if (allowOpenApiBypass) {
      const hasCookie = await pan115Adapter.hasCookieSession();
      const hasOpenApi = Boolean(await secretStore.getSecret("PAN115_ACCESS_TOKEN"));
      if (!hasCookie && hasOpenApi) {
        return null;
      }
    }

    const listed = await pan115Adapter.listSubfolders("0");
    if (!listed.ok) {
      if (is115AuthFailureCode(listed.errorCode)) {
        const qrResult = await maybeAutoStart115QrLogin(requestedRemoteAccess);
        return build115AuthResponse(
          { ok: false, errorCode: listed.errorCode, message: listed.message },
          qrResult
        );
      }
      return {
        isError: true,
        content: [{ type: "text" as const, text: redactString(listed.message) }]
      };
    }

    const rootFolders = listed.folders.slice(0, 20);
    const payload = {
      ok: false,
      needsRootFolderSetup: true,
      code: "NEEDS_DEFAULT_FOLDER_SETUP",
      rootFolders,
      message:
        "首次转存到 115 前，请先选择默认存储根目录（仅询问一次，之后所有转存将自动落到该目录下，不再重复询问）。"
    };
    const folderLines = rootFolders.map((f) => `- \`${f.name}\` (cid: \`${f.cid}\`)`);
    const md = [
      "### 📂 首次使用：请选择 115 默认存储根目录（仅问这一次）",
      "",
      payload.message,
      "",
      ...(folderLines.length > 0 ? ["**您当前 115 根目录下的文件夹：**", ...folderLines, ""] : []),
      "请通过选项选择已有目录、新建专属目录（如 `追剧` / `影视`），或选择保留网盘根目录（`cid=0`）。选完后将立即保存并自动继续刚才的转存。",
      "",
      "```json",
      JSON.stringify(payload, null, 2),
      "```"
    ].join("\n");

    return {
      isError: false,
      content: [{ type: "text" as const, text: redactString(md) }],
      structuredContent: payload as unknown as Record<string, unknown>
    };
  }

  const server = new McpServer({
    name: "starfire-media-finder",
    version: "1.3.0"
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
      canonicalTitle: z
        .string()
        .min(1)
        .max(160)
        .optional()
        .describe("Optional Agent-extracted canonical title used for metadata resolution & ranking."),
      aliases: z
        .array(z.string().min(1).max(160))
        .max(8)
        .optional()
        .describe("Optional Agent-extracted title aliases (original name, short name, romaji/English)."),
      mediaType: z.enum(["movie", "tv", "anime", "documentary", "niche", "unknown"]).optional(),
      year: z.number().int().min(1900).max(2035).optional(),
      season: z.number().int().min(1).max(99).optional(),
      seasonFrom: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe("Optional starting season (inclusive) for multi-season requests."),
      seasonTo: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe("Optional ending season (inclusive) for multi-season requests."),
      episodeFrom: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional starting episode (inclusive) for incremental catch-up."),
      episodeTo: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional ending episode (inclusive) for incremental catch-up."),
      searchKeywords: z
        .array(z.string().min(1).max(160))
        .min(1)
        .max(5)
        .optional()
        .describe(
          "Optional Agent-supplied search keywords (up to 5) queried concurrently per keyword and merged/deduplicated (e.g. ['ReZero 第一季', 'ReZero 第二季', 'ReZero 第四季', 'ReZero OVA'])."
        ),
      preferredResolution: z.enum(["4K", "1080p", "720p", "REMUX", "HDR"]).optional(),
      sourceFilter: z.array(z.enum(["pan115", "baidu", "magnet", "ed2k", "quark", "other"])).optional(),
      maxResults: z.number().int().min(1).max(50).optional(),
      forceRefresh: z
        .boolean()
        .optional()
        .describe("Force bypassing provider cache for fresh recall."),
      allowNiche: z.boolean().optional()
    },
    async (args) => {
      try {
        const activeCfg = getActiveConfig();
        const effectiveArgs = {
          ...args,
          sourceFilter: args.sourceFilter ?? activeCfg.defaultSourceFilter
        };
        const activeAggregator =
          deps.config || deps.providers
            ? searchAggregator
            : new SearchAggregator(metadataService, buildProvidersFromConfig(activeCfg), pan115Inspector);
        const buildLookup = (
          metadata: SearchAggregationResult["metadata"],
          intent: SearchAggregationResult["intent"]
        ) => ({
          externalId: metadata?.externalId,
          seriesTitle: metadata?.title ?? args.canonicalTitle ?? intent.cleanedTitle,
          aliases: [
            intent.cleanedTitle,
            ...(args.canonicalTitle ? [args.canonicalTitle] : []),
            ...(args.aliases ?? []),
            ...(metadata?.originalTitle ? [metadata.originalTitle] : []),
            ...(metadata?.aliases ?? [])
          ]
        });
        const result = await activeAggregator.search(effectiveArgs, {
          lookupRememberedFolders: (metadata, intent) =>
            seriesFolderStore.findAllForSeries(buildLookup(metadata, intent)),
          lookupAllRememberedFolders: (metadata, intent) =>
            seriesFolderStore.listAllForSeries(buildLookup(metadata, intent)).map((e) => ({
              seasonNumber: e.seasonNumber,
              folderKind: inferFolderKind(
                e.seasonNumber,
                e.relativeFolderPath ?? e.folderPath,
                e.folderKind
              ),
              targetCid: e.targetCid,
              folderPath: e.folderPath,
              relativeFolderPath: e.relativeFolderPath,
              transferredEpisodes: e.transferredEpisodes
            })),
          defaultRootLabel: activeCfg.pan115DefaultFolderLabel
        });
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
      targetCid: z
        .string()
        .regex(/^\d+$/, "targetCid must contain digits only")
        .optional()
        .describe("115 destination folder cid (defaults to saved default root or 0)."),
      episodeFrom: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional starting episode (inclusive) to selectively save only new episodes from a rolling share."),
      episodeTo: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional ending episode (inclusive) for selective share transfer."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired, choose 'local' or 'tunnel' for the auto-generated QR login URL (never pops desktop browser).")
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

        const setupPrompt = await maybeRequire115DefaultFolderSetup(
          Boolean(args.targetCid?.trim()),
          args.remoteAccess,
          true
        );
        if (setupPrompt) return setupPrompt;

        const activeCfg = getActiveConfig();
        const result = await pan115Adapter.saveShareLink({
          shareUrl,
          extractCode,
          targetCid: args.targetCid ?? activeCfg.pan115DefaultCid,
          episodeFrom: args.episodeFrom,
          episodeTo: args.episodeTo
        });
        const safeResult = redactUnknown(result);
        if (!safeResult.ok && is115AuthFailureCode(safeResult.errorCode)) {
          const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
          return build115AuthResponse(safeResult, qrResult);
        }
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

  // Tool 3f: Batch Season Pack Transfer (Single or Multi-Season Per-Folder Routing) (REQ-15, REQ-16, REQ-21 — gated by PreToolUse force_ask)
  server.tool(
    "save_115_season_pack",
    "Ensure/create dedicated 115 season folder(s) and transfer organized season pack(s) into each season's own cid. Supports packId, packIds (multiple seasons in one confirmed call), candidateIndices, or explicit items with automatic mixed-season partitioning and CID-hijack protection. Auto-returns a QR login URL (openBrowser: false) if unauthenticated. Write operation gated by explicit approval.",
    {
      packId: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Season pack ID (e.g. 'season-01') from the latest search_media_resources seasonGroups."),
      packIds: z
        .array(z.string().min(1).max(64))
        .min(1)
        .max(12)
        .optional()
        .describe("Multiple season packIds from the latest search (e.g. ['season-01', 'season-02', 'season-04']) to save each season into its own dedicated 115 folder in one confirmed call."),
      candidateIndices: z
        .array(z.number().int().min(1).max(50))
        .min(1)
        .max(20)
        .optional()
        .describe("Optional explicit 1-based candidate indices from latest search_media_resources result."),
      items: z
        .array(
          z.object({
            url: z.string().min(1),
            extractCode: z.string().max(16).optional(),
            label: z.string().max(200).optional()
          })
        )
        .min(1)
        .max(20)
        .optional()
        .describe("Optional explicit share/offline items (survives worker restarts)."),
      folderPath: z
        .string()
        .min(1)
        .max(240)
        .optional()
        .describe("Destination 115 folder path (defaults to pack's recommendedFolderPath, e.g. '/三体/Season 01')."),
      baseCid: z
        .string()
        .regex(/^\d+$/, "baseCid must contain digits only")
        .optional()
        .describe("Optional parent 115 folder cid (defaults to saved default root or 0)."),
      existingTargetCid: z
        .string()
        .regex(/^\d+$/, "existingTargetCid must contain digits only")
        .optional()
        .describe("Optional existing 115 season folder cid to resume into directly without creating duplicates."),
      episodeFrom: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional starting episode (inclusive) for selective catch-up transfer."),
      episodeTo: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional ending episode (inclusive) for selective catch-up transfer."),
      seasonPlans: z
        .array(
          z.object({
            seasonNumber: z
              .number()
              .int()
              .min(0)
              .max(30)
              .describe("Target season number (1..30 for seasons, 0 for Specials/OVA/SP or multi-season bundle)."),
            folderKind: z
              .enum(["season", "specials", "bundle"])
              .optional()
              .describe("Directory kind: 'season' (S01+), 'specials' (OVA/SP/剧场版 under /剧名/Specials), or 'bundle' (multi-season root)."),
            folderPath: z
              .string()
              .min(1)
              .max(240)
              .describe("Explicit destination 115 folder path relative to baseCid (e.g. '/ReZero/Season 01', '/ReZero/Specials')."),
            candidateIndices: z
              .array(z.number().int().min(1).max(50))
              .min(1)
              .max(20)
              .optional(),
            items: z
              .array(
                z.object({
                  url: z.string().min(1),
                  extractCode: z.string().max(16).optional(),
                  label: z.string().max(200).optional()
                })
              )
              .min(1)
              .max(20)
              .optional(),
            existingTargetCid: z
              .string()
              .regex(/^\d+$/, "existingTargetCid must contain digits only")
              .optional(),
            episodeFrom: z.number().int().min(1).max(500).optional(),
            episodeTo: z.number().int().min(1).max(500).optional()
          })
        )
        .min(1)
        .max(12)
        .optional()
        .describe(
          "Preferred explicit Agent-decided routing plans per season or Specials directory. Each plan keeps its explicit folderPath without regex re-partitioning, while enforcing full risk/channel/CID-ownership checks."
        ),
      confirmedManualReview: z
        .boolean()
        .optional()
        .describe("Confirm manual review for any magnet/ed2k items included in the season pack."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired, choose 'local' or 'tunnel' for the auto-generated QR login URL (never pops desktop browser).")
    },
    async (args) => {
      try {
        interface ResolvedPackItem {
          candidateIndex?: number;
          label?: string;
          url: string;
          extractCode?: string;
          fileNames?: string[];
        }
        interface SeasonExecutionJob {
          seasonNumber: number;
          folderKind: SeriesFolderKind;
          folderPath: string;
          targetCidOverride?: string;
          episodeFrom?: number;
          episodeTo?: number;
          items: ResolvedPackItem[];
        }

        const isTrailingLeafSegment = (seg: string): boolean =>
          SEASON_SEGMENT_RE.test(seg) || SPECIALS_SEGMENT_RE.test(seg);
        const BUNDLE_LEAF_SEGMENT_RE =
          /^(?:全集|合集|complete(?:\s*series|\s*collection)?|extras?|collection|box\s*set)$/i;
        const isGenericLeafSegment = (seg: string): boolean =>
          isTrailingLeafSegment(seg) || BUNDLE_LEAF_SEGMENT_RE.test(seg);

        const extractSeriesSegment = (rawPath: string): string => {
          const segs = rawPath
            .split("/")
            .map((s) => s.trim())
            .filter(Boolean);
          if (segs.length === 0) return "";
          const last = segs[segs.length - 1]!;
          if (segs.length >= 2 && isGenericLeafSegment(last)) {
            return segs[segs.length - 2]!;
          }
          if (segs.length === 1 && isGenericLeafSegment(last)) {
            return "";
          }
          return last;
        };

        const splitTrailingYear = (seg: string): { base: string; year?: string } => {
          const m = seg.trim().match(/^(.*?)\s*[（(]((?:19|20)\d{2})[）)]\s*$/u);
          if (m && m[1]?.trim()) {
            return { base: m[1].trim(), year: m[2] };
          }
          return { base: seg.trim() };
        };

        const yearsCompatible = (a?: string, b?: string): boolean => !a || !b || a === b;

        const resolveSeriesMemoryIdentity = (
          relPath: string,
          searchMeta: typeof lastSearchResult extends undefined ? undefined : NonNullable<typeof lastSearchResult>["metadata"] | undefined,
          cleanedTitle?: string
        ) => {
          const rawAliases = Array.from(
            new Set(
              [
                ...(searchMeta?.originalTitle ? [searchMeta.originalTitle] : []),
                ...(searchMeta?.aliases ?? []),
                ...(cleanedTitle ? [cleanedTitle] : [])
              ].filter(Boolean)
            )
          );
          const metaYear =
            searchMeta?.year !== undefined && Number.isFinite(searchMeta.year)
              ? String(searchMeta.year)
              : undefined;
          const lastSearchTokens = new Set<string>();
          const lastSearchBaseTokens = new Set<string>();
          for (const candidate of [searchMeta?.title, ...rawAliases]) {
            if (!candidate) continue;
            const tok = normalizeLookupToken(candidate);
            if (tok) lastSearchTokens.add(tok);
            const { base } = splitTrailingYear(candidate);
            const baseTok = normalizeLookupToken(base);
            if (baseTok) lastSearchBaseTokens.add(baseTok);
          }

          const seriesSegment = extractSeriesSegment(relPath);
          const segToken = normalizeLookupToken(seriesSegment);
          const segParsed = splitTrailingYear(seriesSegment);
          const segBaseToken = normalizeLookupToken(segParsed.base);
          const matchesLastSearch =
            Boolean(segToken) &&
            lastSearchTokens.size > 0 &&
            (lastSearchTokens.has(segToken) ||
              (Boolean(segBaseToken) &&
                lastSearchBaseTokens.has(segBaseToken) &&
                yearsCompatible(segParsed.year, metaYear)));

          return {
            seriesSegment,
            segToken,
            segBaseToken,
            segYear: segParsed.year,
            matchesLastSearch,
            lastSearchTokens,
            lastSearchBaseTokens,
            metaYear,
            externalId: matchesLastSearch ? searchMeta?.externalId : undefined,
            seriesTitle: matchesLastSearch
              ? (searchMeta?.title ?? cleanedTitle ?? seriesSegment)
              : seriesSegment,
            aliases: matchesLastSearch ? rawAliases : []
          };
        };

        const formatJobSeasonLabel = (seasonNumber: number, folderKind: SeriesFolderKind): string =>
          folderKind === "specials"
            ? "Specials (OVA/SP)"
            : seasonNumber === 0
              ? "多季合集"
              : `第 ${seasonNumber} 季`;

        const sanitizePlanFolderPath = (rawPath: string): string | null => {
          const rawSegs = rawPath.split("/").map((s) => s.trim()).filter(Boolean);
          const cleanSegs: string[] = [];
          for (const seg of rawSegs) {
            if (seg === "." || seg === "..") return null;
            const cleaned = sanitizeFolderSegment(seg, "");
            if (!cleaned) return null;
            cleanSegs.push(cleaned);
          }
          if (cleanSegs.length === 0) return null;
          return `/${cleanSegs.join("/")}`;
        };

        const cidMatchesJob = (
          owner: RememberedSeriesFolder,
          seasonNumber: number,
          folderKind: SeriesFolderKind,
          seriesLookup?: { externalId?: string; seriesTitle?: string; aliases?: string[] }
        ): boolean => {
          const ownerKind = inferFolderKind(
            owner.seasonNumber,
            owner.relativeFolderPath ?? owner.folderPath,
            owner.folderKind
          );
          if (owner.seasonNumber !== seasonNumber || ownerKind !== folderKind) {
            return false;
          }
          if (seriesLookup?.seriesTitle) {
            return entryMatchesSeries(owner, {
              externalId: seriesLookup.externalId,
              seriesTitle: seriesLookup.seriesTitle,
              aliases: seriesLookup.aliases
            });
          }
          return true;
        };

        const explicitTargetFolderPath = args.folderPath?.trim();
        const explicitFolderSeason = explicitTargetFolderPath
          ? extractSeasonNumberFromFolderPath(explicitTargetFolderPath)
          : undefined;
        const explicitCidOverride = args.existingTargetCid?.trim();
        const defaultSeriesFallback = lastSearchResult?.metadata?.title ?? lastSearchResult?.intent.cleanedTitle;
        const seriesBaseFallback = `/${sanitizeFolderSegment(defaultSeriesFallback || "StarfireSeries", "StarfireSeries")}`;
        const jobs: SeasonExecutionJob[] = [];

        const buildItemRiskError = (item: {
          url: string;
          label?: string;
          extractCode?: string;
        }): { error: string } | { resolved: ResolvedPackItem } => {
          const trimmedUrl = item.url.trim();
          const normUrl = normalizeUrlForDedup(trimmedUrl);
          const cachedMatch = lastSearchResult?.candidates.find(
            (c) => normalizeUrlForDedup(c.url) === normUrl
          );
          if (cachedMatch?.riskLevel === "high") {
            return { error: `链接 #${cachedMatch.index} 被标记为高风险，已阻止批量转存。` };
          }
          const sourceType = detectSourceType(trimmedUrl);
          if (sourceType === "baidu" || sourceType === "quark") {
            return {
              error: `检测到非 115 渠道链接（来源：${sourceType}），save_115_season_pack 仅支持 115 分享或磁力/电驴/直链离线资源。`
            };
          }
          const risk = assessCandidateRisk(
            {
              provider: "manual",
              title: item.label ?? cachedMatch?.title ?? "",
              url: trimmedUrl,
              extractCode: item.extractCode
            },
            sourceType
          );
          if (risk.riskLevel === "high") {
            return { error: `检测到高风险链接（${risk.riskReasons.join("；")}），已阻止批量转存。` };
          }
          return {
            resolved: {
              candidateIndex: cachedMatch?.index,
              url: trimmedUrl,
              extractCode: item.extractCode,
              label: item.label?.trim() || cachedMatch?.title,
              fileNames: cachedMatch?.fileNames
            } satisfies ResolvedPackItem
          };
        };

        const partitionItemsIntoJobs = (
          itemsToRoute: ResolvedPackItem[],
          baseFolderArg?: string
        ): SeasonExecutionJob[] => {
          const detectedSeasons = itemsToRoute.map((item) => {
            const info = parseSeriesInfo(item.label ?? "", item.fileNames);
            if (info.isMultiSeason) return 0;
            if (info.seasons.length === 1) return info.seasons[0]!;
            return undefined;
          });
          const distinctExplicit = new Set(
            detectedSeasons.filter((s): s is number => s !== undefined)
          );
          const singleDetected =
            distinctExplicit.size === 1 ? Array.from(distinctExplicit)[0] : undefined;

          const shouldPartition =
            distinctExplicit.size > 1 ||
            (singleDetected !== undefined &&
              ((explicitFolderSeason !== undefined && singleDetected !== explicitFolderSeason) ||
                (explicitFolderSeason === undefined && singleDetected >= 1)));

          if (shouldPartition) {
            const strippedBase = baseFolderArg
              ? stripTrailingSeasonFolderSegment(baseFolderArg)
              : "";
            const basePath = strippedBase || seriesBaseFallback;
            const buckets = new Map<number, ResolvedPackItem[]>();
            const fallbackSeason =
              explicitFolderSeason ??
              (distinctExplicit.size === 1 ? singleDetected : undefined) ??
              lastSearchResult?.intent.season ??
              1;
            for (let i = 0; i < itemsToRoute.length; i += 1) {
              const s = detectedSeasons[i] ?? fallbackSeason;
              const list = buckets.get(s) ?? [];
              list.push(itemsToRoute[i]!);
              buckets.set(s, list);
            }
            const sortedSeasons = Array.from(buckets.keys()).sort((a, b) => {
              if (a === 0) return 1;
              if (b === 0) return -1;
              return a - b;
            });
            const singleJobResult = sortedSeasons.length === 1;
            return sortedSeasons.map((seasonNum) => {
              const folderPath =
                seasonNum === 0
                  ? basePath
                  : `${basePath}/Season ${String(seasonNum).padStart(2, "0")}`;
              const cidOwner = explicitCidOverride
                ? seriesFolderStore.findByTargetCid(explicitCidOverride)
                : undefined;
              const folderKind = inferFolderKind(seasonNum, folderPath);
              const cidConflictsWithSeason =
                Boolean(cidOwner) && !cidMatchesJob(cidOwner!, seasonNum, folderKind);
              const allowExplicitCid =
                singleJobResult &&
                explicitCidOverride &&
                !cidConflictsWithSeason &&
                (explicitFolderSeason === undefined || explicitFolderSeason === seasonNum);
              return {
                seasonNumber: seasonNum,
                folderKind,
                folderPath,
                targetCidOverride: allowExplicitCid ? explicitCidOverride : undefined,
                episodeFrom: args.episodeFrom,
                episodeTo: args.episodeTo,
                items: buckets.get(seasonNum)!
              };
            });
          }

          const resolvedSeason =
            explicitFolderSeason ?? singleDetected ?? lastSearchResult?.intent.season ?? 1;
          const resolvedFolderPath = baseFolderArg || seriesBaseFallback;
          const resolvedKind = inferFolderKind(resolvedSeason, resolvedFolderPath);
          const cidOwnerSingle = explicitCidOverride
            ? seriesFolderStore.findByTargetCid(explicitCidOverride)
            : undefined;
          const safeSingleCidOverride =
            explicitCidOverride &&
            (!cidOwnerSingle || cidMatchesJob(cidOwnerSingle, resolvedSeason, resolvedKind))
              ? explicitCidOverride
              : undefined;
          return [
            {
              seasonNumber: resolvedSeason,
              folderKind: resolvedKind,
              folderPath: resolvedFolderPath,
              targetCidOverride: safeSingleCidOverride,
              episodeFrom: args.episodeFrom,
              episodeTo: args.episodeTo,
              items: itemsToRoute
            }
          ];
        };

        const requestedPackIds = Array.from(
          new Set([
            ...(args.packIds ?? []),
            ...(args.packId ? [args.packId] : [])
          ].map((id) => id.trim()).filter(Boolean))
        );

        if (args.seasonPlans && args.seasonPlans.length > 0) {
          const metaForPlan = lastSearchResult?.metadata;
          const activeCfgForPlan = getActiveConfig();
          const rootLabelClean =
            activeCfgForPlan.pan115DefaultCid !== "0" && activeCfgForPlan.pan115DefaultFolderLabel
              ? `/${activeCfgForPlan.pan115DefaultFolderLabel.trim().replace(/^\/+|\/+$/g, "")}`
              : "";
          for (const plan of args.seasonPlans) {
            if (plan.seasonNumber >= 1 && plan.folderKind === "specials") {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 配置冲突：seasonNumber=${plan.seasonNumber} 不能与 folderKind="specials" 同时使用。Specials/OVA/SP 请使用 seasonNumber: 0 且 folderKind: "specials"。`
                  }
                ]
              };
            }
            if (plan.seasonNumber === 0 && plan.folderKind === "season") {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 配置冲突：seasonNumber=0 不能与 folderKind="season" 同时使用。常规分季请使用 seasonNumber >= 1，Specials 请使用 folderKind="specials"，多季合集请使用 folderKind="bundle"。`
                  }
                ]
              };
            }
            if (plan.seasonNumber >= 1 && plan.folderKind === "bundle") {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 配置冲突：seasonNumber=${plan.seasonNumber} 不能与 folderKind="bundle" 同时使用。多季合集请使用 seasonNumber: 0 且 folderKind: "bundle"。`
                  }
                ]
              };
            }
            const cleanFolderPath = sanitizePlanFolderPath(plan.folderPath);
            if (!cleanFolderPath) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 中的 folderPath ${formatInlineCode(plan.folderPath, 120)} 清洗后为空或非法，请提供合法目录路径（如 '/剧名/Season 01' 或 '/剧名/Specials'）。`
                  }
                ]
              };
            }
            const planKind = inferFolderKind(plan.seasonNumber, cleanFolderPath, plan.folderKind);
            const planItems: ResolvedPackItem[] = [];
            const seenPlanUrls = new Set<string>();
            const pushPlanItem = (item: ResolvedPackItem): void => {
              const key = normalizeUrlForDedup(item.url);
              if (seenPlanUrls.has(key)) return;
              seenPlanUrls.add(key);
              planItems.push(item);
            };

            if (plan.candidateIndices && plan.candidateIndices.length > 0) {
              if (!lastSearchResult || lastSearchResult.candidates.length === 0) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: "当前会话没有可用的最近检索缓存，请重新调用 search_media_resources 或在 seasonPlans.items 中直接传入链接。"
                    }
                  ]
                };
              }
              for (const idx of plan.candidateIndices) {
                const cand = lastSearchResult.candidates.find((c) => c.index === idx);
                if (!cand) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `未在最近检索结果中找到候选编号 #${idx}。` }]
                  };
                }
                if (cand.riskLevel === "high") {
                  return {
                    isError: true,
                    content: [{ type: "text", text: `候选 #${idx} 风险等级为高，已拒绝批量转存。` }]
                  };
                }
                if (cand.sourceType !== "pan115" && cand.recommendedChannel !== "115") {
                  return {
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: `候选 #${idx} 来源为 ${cand.sourceType}，不支持转存到 115 目录。`
                      }
                    ]
                  };
                }
                pushPlanItem({
                  candidateIndex: cand.index,
                  label: cand.title,
                  url: cand.url,
                  extractCode: cand.extractCode,
                  fileNames: cand.fileNames
                });
              }
            }

            if (plan.items && plan.items.length > 0) {
              for (const item of plan.items) {
                const check = buildItemRiskError(item);
                if ("error" in check) {
                  return {
                    isError: true,
                    content: [{ type: "text", text: check.error }]
                  };
                }
                pushPlanItem(check.resolved);
              }
            }

            if (planItems.length === 0) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 目标目录 ${formatInlineCode(cleanFolderPath, 160)} 未提供任何 candidateIndices 或 items。`
                  }
                ]
              };
            }
            if (planItems.length > 20) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `seasonPlans 目标目录 ${formatInlineCode(cleanFolderPath, 160)} 去重后包含 ${planItems.length} 条链接，超过单次上限 20 条，请拆分为多次调用。`
                  }
                ]
              };
            }

            if (plan.existingTargetCid) {
              const cidOwner = seriesFolderStore.findByTargetCid(plan.existingTargetCid);
              const relPlanPath =
                rootLabelClean && rootLabelClean !== "/" && cleanFolderPath.startsWith(`${rootLabelClean}/`)
                  ? cleanFolderPath.slice(rootLabelClean.length)
                  : cleanFolderPath;
              const planIdentity = resolveSeriesMemoryIdentity(
                relPlanPath,
                metaForPlan,
                lastSearchResult?.intent.cleanedTitle
              );
              const planSeriesTitle = planIdentity.seriesTitle || planIdentity.seriesSegment;
              if (
                cidOwner &&
                !cidMatchesJob(cidOwner, plan.seasonNumber, planKind, {
                  externalId: planIdentity.externalId,
                  seriesTitle: planSeriesTitle,
                  aliases: planIdentity.aliases
                })
              ) {
                const ownerLabel = formatJobSeasonLabel(
                  cidOwner.seasonNumber,
                  inferFolderKind(
                    cidOwner.seasonNumber,
                    cidOwner.relativeFolderPath ?? cidOwner.folderPath,
                    cidOwner.folderKind
                  )
                );
                const targetLabel = formatJobSeasonLabel(plan.seasonNumber, planKind);
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `指定的 existingTargetCid (${formatInlineCode(plan.existingTargetCid, 32)}) 已绑定到 ${cidOwner.seriesTitle} / ${ownerLabel} 目录 ${formatInlineCode(cidOwner.folderPath, 160)}，与目标 ${planSeriesTitle} / ${targetLabel} 不匹配，已阻止跨剧/跨季误存。`
                    }
                  ]
                };
              }
            }

            jobs.push({
              seasonNumber: plan.seasonNumber,
              folderKind: planKind,
              folderPath: cleanFolderPath,
              targetCidOverride: plan.existingTargetCid?.trim(),
              episodeFrom: plan.episodeFrom ?? args.episodeFrom,
              episodeTo: plan.episodeTo ?? args.episodeTo,
              items: planItems
            });
          }
        } else if (args.items && args.items.length > 0) {
          const resolvedItems: ResolvedPackItem[] = [];
          for (const item of args.items) {
            const check = buildItemRiskError(item);
            if ("error" in check) {
              return {
                isError: true,
                content: [{ type: "text", text: check.error }]
              };
            }
            resolvedItems.push(check.resolved);
          }
          jobs.push(...partitionItemsIntoJobs(resolvedItems, explicitTargetFolderPath));
        } else if (requestedPackIds.length > 0) {
          const isSinglePack = requestedPackIds.length === 1;
          for (const pid of requestedPackIds) {
            const pack = lastSearchResult?.seasonGroups?.find((g) => g.packId === pid);
            if (!pack || !lastSearchResult) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `未在最近检索结果中找到打包方案 \`${pid}\`（可能已重启或未检索）。请重新调用 search_media_resources 或直接传入 items。`
                  }
                ]
              };
            }
            const packItems: ResolvedPackItem[] = [];
            for (const idx of pack.candidateIndices) {
              const cand = lastSearchResult.candidates.find((c) => c.index === idx);
              if (!cand) continue;
              if (cand.riskLevel === "high") {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `打包方案 \`${pid}\` 中的候选 #${idx} 被标记为高风险，已阻止自动批量转存。`
                    }
                  ]
                };
              }
              packItems.push({
                candidateIndex: cand.index,
                label: cand.title,
                url: cand.url,
                extractCode: cand.extractCode,
                fileNames: cand.fileNames
              });
            }
            if (packItems.length === 0) continue;

            const overridesDifferentSeason =
              isSinglePack &&
              explicitFolderSeason !== undefined &&
              explicitFolderSeason !== pack.seasonNumber;
            const jobSeason = overridesDifferentSeason ? explicitFolderSeason! : pack.seasonNumber;
            const jobFolderPath =
              isSinglePack && explicitTargetFolderPath
                ? explicitTargetFolderPath
                : pack.recommendedFolderPath;
            const jobKind = inferFolderKind(jobSeason, jobFolderPath);
            let jobCidOverride: string | undefined;
            if (isSinglePack) {
              if (explicitCidOverride) {
                const cidOwner = seriesFolderStore.findByTargetCid(explicitCidOverride);
                if (cidOwner && !cidMatchesJob(cidOwner, jobSeason, jobKind)) {
                  const ownerLabel = formatJobSeasonLabel(
                    cidOwner.seasonNumber,
                    inferFolderKind(
                      cidOwner.seasonNumber,
                      cidOwner.relativeFolderPath ?? cidOwner.folderPath,
                      cidOwner.folderKind
                    )
                  );
                  const targetLabel = formatJobSeasonLabel(jobSeason, jobKind);
                  return {
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: `指定的 existingTargetCid (${formatInlineCode(explicitCidOverride, 32)}) 已绑定到 ${ownerLabel} 目录 ${formatInlineCode(cidOwner.folderPath, 160)}，与目标 ${targetLabel} 不匹配，已阻止跨季误存。`
                      }
                    ]
                  };
                }
                jobCidOverride = explicitCidOverride;
              } else {
                jobCidOverride = overridesDifferentSeason ? undefined : pack.existingTargetCid;
              }
            } else {
              jobCidOverride = pack.existingTargetCid;
            }

            jobs.push({
              seasonNumber: jobSeason,
              folderKind: jobKind,
              folderPath: jobFolderPath,
              targetCidOverride: jobCidOverride,
              episodeFrom: args.episodeFrom ?? pack.episodeFrom,
              episodeTo: args.episodeTo ?? pack.episodeTo,
              items: packItems
            });
          }
        } else if (args.candidateIndices && args.candidateIndices.length > 0) {
          if (!lastSearchResult || lastSearchResult.candidates.length === 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "当前会话没有可用的最近检索缓存，请重新调用 search_media_resources 或直接传入 items。"
                }
              ]
            };
          }
          const resolvedItems: ResolvedPackItem[] = [];
          for (const idx of args.candidateIndices) {
            const cand = lastSearchResult.candidates.find((c) => c.index === idx);
            if (!cand) {
              return {
                isError: true,
                content: [{ type: "text", text: `未在最近检索结果中找到候选编号 #${idx}。` }]
              };
            }
            if (cand.riskLevel === "high") {
              return {
                isError: true,
                content: [{ type: "text", text: `候选 #${idx} 风险等级为高，已拒绝批量转存。` }]
              };
            }
            if (cand.sourceType !== "pan115" && cand.recommendedChannel !== "115") {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `候选 #${idx} 来源为 ${cand.sourceType}，不支持转存到 115 目录。`
                  }
                ]
              };
            }
            resolvedItems.push({
              candidateIndex: cand.index,
              label: cand.title,
              url: cand.url,
              extractCode: cand.extractCode,
              fileNames: cand.fileNames
            });
          }
          jobs.push(...partitionItemsIntoJobs(resolvedItems, explicitTargetFolderPath));
        }

        if (jobs.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "请提供 packId（例如 'season-01'）、packIds（例如 ['season-01','season-02']）、candidateIndices 或显式 items。"
              }
            ]
          };
        }

        const activeCfg = getActiveConfig();
        const meta = lastSearchResult?.metadata;
        const effectiveBaseCid = args.baseCid ?? activeCfg.pan115DefaultCid;
        const cleanRoot =
          effectiveBaseCid === activeCfg.pan115DefaultCid &&
          activeCfg.pan115DefaultCid !== "0" &&
          activeCfg.pan115DefaultFolderLabel
            ? `/${activeCfg.pan115DefaultFolderLabel.trim().replace(/^\/+|\/+$/g, "")}`
            : "";

        // Strip cleanRoot BEFORE extracting seriesTitleForMemory so restarted calls with '/追剧/ReZero/Season 04'
        // never record '追剧' as the series title! (H2)
        const stripRootPrefix = (rawPath: string): string => {
          if (cleanRoot && cleanRoot !== "/") {
            const cleanTarget = `/${rawPath.trim().replace(/^\/+|\/+$/g, "")}`;
            if (cleanTarget.startsWith(`${cleanRoot}/`)) {
              return cleanTarget.slice(cleanRoot.length);
            }
          }
          return rawPath;
        };
        const normalizedJobs = jobs.map((job) => ({
          ...job,
          relativeFolderPath: stripRootPrefix(job.folderPath)
        }));
        // Resolve each job's series memory identity and remembered folder strictly per job
        // so multi-series seasonPlans never pollute lastSearchResult's metadata or hijack another show's CID.
        const jobLookups = normalizedJobs.map((job) => {
          const identity = resolveSeriesMemoryIdentity(
            job.relativeFolderPath,
            meta,
            lastSearchResult?.intent.cleanedTitle
          );
          const {
            segToken: jobSegToken,
            segBaseToken: jobSegBaseToken,
            segYear: jobSegYear,
            matchesLastSearch: jobMatchesLastSearch,
            lastSearchTokens,
            lastSearchBaseTokens,
            metaYear,
            externalId: memoryExternalId,
            seriesTitle: memorySeriesTitle,
            aliases: memoryAliases
          } = identity;

          const candidateRemembered = memorySeriesTitle
            ? seriesFolderStore.find({
                externalId: memoryExternalId,
                seriesTitle: memorySeriesTitle,
                aliases: memoryAliases,
                seasonNumber: job.seasonNumber,
                folderKind: job.folderKind
              })
            : undefined;

          let matchedRemembered: RememberedSeriesFolder | undefined;
          let effectiveCidOverride = job.targetCidOverride;
          if (candidateRemembered) {
            const rememberedPath =
              candidateRemembered.relativeFolderPath || candidateRemembered.folderPath;
            const rememberedSeason = extractSeasonNumberFromFolderPath(rememberedPath);
            const seasonMatches =
              job.seasonNumber === 0 ||
              rememberedSeason === undefined ||
              rememberedSeason === job.seasonNumber;
            const rememberedSeriesSeg = extractSeriesSegment(rememberedPath);
            const remToken = normalizeLookupToken(rememberedSeriesSeg);
            const remParsed = splitTrailingYear(rememberedSeriesSeg);
            const remBaseToken = normalizeLookupToken(remParsed.base);
            const seriesDirMatches =
              Boolean(jobSegToken && remToken) &&
              (remToken === jobSegToken ||
                (Boolean(jobSegBaseToken) &&
                  Boolean(remBaseToken) &&
                  remBaseToken === jobSegBaseToken &&
                  yearsCompatible(jobSegYear, remParsed.year)) ||
                (jobMatchesLastSearch &&
                  (lastSearchTokens.has(remToken) ||
                    (Boolean(remBaseToken) &&
                      lastSearchBaseTokens.has(remBaseToken) &&
                      yearsCompatible(remParsed.year, metaYear)))));
            if (seasonMatches && seriesDirMatches) {
              matchedRemembered = candidateRemembered;
              if (!effectiveCidOverride) {
                effectiveCidOverride = candidateRemembered.targetCid;
              }
            }
          }
          return {
            job,
            memoryExternalId,
            memorySeriesTitle,
            memoryAliases,
            matchedRemembered,
            effectiveCidOverride
          };
        });

        // Require one-time root folder selection once if ANY job lacks both baseCid and effectiveCidOverride
        const allJobsHaveCid = jobLookups.every((j) => Boolean(args.baseCid?.trim() || j.effectiveCidOverride));
        const setupPrompt = await maybeRequire115DefaultFolderSetup(allJobsHaveCid, args.remoteAccess);
        if (setupPrompt) return setupPrompt;

        const executedResults: Array<{
          seasonNumber: number;
          folderKind: SeriesFolderKind;
          seasonLabel: string;
          relativeFolderPath: string;
          displayFolderPath: string;
          result: ReturnType<typeof redactUnknown<Awaited<ReturnType<typeof pan115Adapter.saveSeasonPack>>>>;
        }> = [];

        for (let jobIdx = 0; jobIdx < jobLookups.length; jobIdx += 1) {
          const {
            job,
            memoryExternalId,
            memorySeriesTitle,
            memoryAliases,
            matchedRemembered,
            effectiveCidOverride
          } = jobLookups[jobIdx]!;
          const relSegs = job.relativeFolderPath
            .split("/")
            .map((s) => s.trim())
            .filter(Boolean);
          // Align seriesAliases strictly to the series folder segment index (never parent category folders like '影视' or leaf 'Specials'!) (H1)
          const seriesSegIdx =
            relSegs.length >= 2 && isGenericLeafSegment(relSegs[relSegs.length - 1]!)
              ? relSegs.length - 2
              : relSegs.length - 1;
          const alignedSegmentAliases = relSegs.map((_s, idx) =>
            idx === seriesSegIdx ? memoryAliases : []
          );

          const result = await pan115Adapter.saveSeasonPack({
            folderPath: job.relativeFolderPath,
            baseCid: effectiveBaseCid,
            targetCidOverride: effectiveCidOverride,
            segmentAliases: alignedSegmentAliases,
            episodeFrom: job.episodeFrom,
            episodeTo: job.episodeTo,
            items: job.items.map((it) => ({
              candidateIndex: it.candidateIndex,
              label: it.label,
              url: it.url,
              extractCode: it.extractCode
            })),
            confirmedManualReview: args.confirmedManualReview
          });
          const rawSafeResult = redactUnknown(result);
          const matchedSameCid =
            Boolean(matchedRemembered) && matchedRemembered!.targetCid === rawSafeResult.targetCid;
          const resolvedReusedRelPath =
            rawSafeResult.reusedExistingCid && matchedSameCid && matchedRemembered?.relativeFolderPath
              ? matchedRemembered.relativeFolderPath
              : undefined;
          const resolvedReusedDisplayPath =
            rawSafeResult.reusedExistingCid && matchedSameCid && matchedRemembered?.folderPath
              ? matchedRemembered.folderPath
              : undefined;
          const effectiveRelPath = resolvedReusedRelPath ?? rawSafeResult.folderPath;
          const effectiveDisplayPath =
            resolvedReusedDisplayPath ??
            buildDisplayFolderPath(effectiveRelPath, activeCfg.pan115DefaultFolderLabel);
          const safeResult =
            rawSafeResult.reusedExistingCid && (resolvedReusedDisplayPath || resolvedReusedRelPath)
              ? {
                  ...rawSafeResult,
                  folderPath: effectiveDisplayPath
                }
              : rawSafeResult;

          // Persist staleCidForgotten and any succeeded items BEFORE returning on mid-batch auth failure! (H3)
          if (safeResult.staleCidForgotten) {
            seriesFolderStore.forgetTargetCid(safeResult.staleCidForgotten);
          }
          if (safeResult.succeededCount > 0 && memorySeriesTitle) {
            const savedEpisodes = new Set<number>();
            for (const item of safeResult.itemResults) {
              if (!item.ok) continue;
              const textSources = [item.label ?? "", ...(item.itemNames ?? [])];
              for (const txt of textSources) {
                if (!txt) continue;
                const parsedEps = parseSeriesInfo(txt).episodes;
                for (const ep of parsedEps) {
                  if (
                    (job.episodeFrom === undefined && job.episodeTo === undefined) ||
                    isEpisodeInTargetRange(ep, job.episodeFrom, job.episodeTo)
                  ) {
                    savedEpisodes.add(ep);
                  }
                }
              }
            }
            const persistedRelPath = resolvedReusedRelPath ?? rawSafeResult.folderPath;
            const persistedDisplayPath =
              resolvedReusedDisplayPath ??
              buildDisplayFolderPath(persistedRelPath, activeCfg.pan115DefaultFolderLabel);
            seriesFolderStore.remember({
              externalId: memoryExternalId,
              seriesTitle: memorySeriesTitle,
              aliases: memoryAliases,
              seasonNumber: job.seasonNumber,
              folderKind: job.folderKind,
              baseCid: effectiveBaseCid,
              targetCid: safeResult.targetCid,
              folderPath: persistedDisplayPath,
              relativeFolderPath: persistedRelPath,
              transferredEpisodes: Array.from(savedEpisodes)
            });
          }

          if (!safeResult.ok && is115AuthFailureCode(safeResult.errorCode)) {
            const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
            const completedSeasons = executedResults.map((er) => ({
              seasonNumber: er.seasonNumber,
              folderKind: er.folderKind,
              seasonLabel: er.seasonLabel,
              folderPath: buildDisplayFolderPath(er.result.folderPath, activeCfg.pan115DefaultFolderLabel),
              succeededCount: er.result.succeededCount
            }));
            const pendingSeasons = jobLookups.slice(jobIdx).map((j) => ({
              seasonNumber: j.job.seasonNumber,
              folderKind: j.job.folderKind,
              seasonLabel: formatJobSeasonLabel(j.job.seasonNumber, j.job.folderKind),
              folderPath: buildDisplayFolderPath(j.job.relativeFolderPath, activeCfg.pan115DefaultFolderLabel)
            }));
            const authResp = build115AuthResponse(
              {
                ...safeResult,
                completedSeasons,
                pendingSeasons
              },
              qrResult
            );
            if (completedSeasons.length > 0 && authResp.content[0]) {
              const summaryNote = `\n\n> **已完成季别**：${completedSeasons.map((c) => `${c.seasonLabel} (${formatInlineCode(c.folderPath, 160)}, ${c.succeededCount} 项)`).join("、")}。扫码后只需补存剩余季别：${pendingSeasons.map((p) => p.seasonLabel).join("、")}。\n`;
              authResp.content[0].text = redactString(`${authResp.content[0].text}${summaryNote}`);
            }
            return authResp;
          }

          executedResults.push({
            seasonNumber: job.seasonNumber,
            folderKind: job.folderKind,
            seasonLabel: formatJobSeasonLabel(job.seasonNumber, job.folderKind),
            relativeFolderPath: effectiveRelPath,
            displayFolderPath: effectiveDisplayPath,
            result: safeResult
          });
        }

        if (executedResults.length === 1) {
          const single = executedResults[0]!.result;
          return {
            isError: !single.ok,
            content: [
              {
                type: "text",
                text: redactString(JSON.stringify(single, null, 2))
              }
            ],
            structuredContent: single as unknown as Record<string, unknown>
          };
        }

        const countSkipped = (r: { itemResults: Array<{ skippedCount?: number; skippedNoMatch?: boolean }> }) =>
          r.itemResults.reduce((acc, it) => acc + (it.skippedCount ?? (it.skippedNoMatch ? 1 : 0)), 0);
        const totalSucceeded = executedResults.reduce((s, r) => s + r.result.succeededCount, 0);
        const totalFailed = executedResults.reduce((s, r) => s + r.result.failedCount, 0);
        const totalSkipped = executedResults.reduce((s, r) => s + countSkipped(r.result), 0);
        const allOk = executedResults.every((r) => r.result.ok);
        const multiPayload = {
          ok: allOk,
          multiSeason: true,
          succeededCount: totalSucceeded,
          failedCount: totalFailed,
          skippedCount: totalSkipped,
          seasonResults: executedResults.map((r) => ({
            seasonNumber: r.seasonNumber,
            folderKind: r.folderKind,
            seasonLabel: r.seasonLabel,
            ok: r.result.ok,
            targetCid: r.result.targetCid,
            folderPath: r.displayFolderPath,
            relativeFolderPath: r.relativeFolderPath,
            reusedExistingCid: r.result.reusedExistingCid,
            succeededCount: r.result.succeededCount,
            failedCount: r.result.failedCount,
            skippedCount: countSkipped(r.result),
            message: r.result.message
          }))
        };
        const mdLines = [
          `### 📺 多季分目录转存结果（成功 ${totalSucceeded} · 失败 ${totalFailed}${totalSkipped > 0 ? ` · 跳过 ${totalSkipped}` : ""}）`,
          "",
          "| 季别 | 目标 115 目录 | `cid` | 成功 / 失败 | 状态 |",
          "| :--- | :--- | :---: | :---: | :--- |",
          ...multiPayload.seasonResults.map((sr) => {
            const safePath = sr.folderPath.replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\r?\n/g, " ");
            const safeLabel = sr.seasonLabel.replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\r?\n/g, " ");
            const safeCid = (sr.targetCid || "-").replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\r?\n/g, " ");
            return `| ${safeLabel} | \`${safePath}\`${sr.reusedExistingCid ? " (续传)" : ""} | \`${safeCid}\` | ${sr.succeededCount} / ${sr.failedCount} | ${sr.ok ? "✅ 成功" : "⚠️ 异常"} |`;
          }),
          "",
          "```json",
          JSON.stringify(multiPayload, null, 2),
          "```"
        ];
        return {
          isError: !allOk,
          content: [{ type: "text", text: redactString(mdLines.join("\n")) }],
          structuredContent: multiPayload as unknown as Record<string, unknown>
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`115 season pack transfer error: ${(err as Error).message}`)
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
      targetCid: z
        .string()
        .regex(/^\d+$/, "targetCid must contain digits only")
        .optional()
        .describe("115 destination folder cid (defaults to PAN115_DEFAULT_CID or 0)."),
      confirmedManualReview: z
        .boolean()
        .optional()
        .describe("Confirm that the user visually verified candidate filename/size/risk before submitting."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired, choose 'local' or 'tunnel' for the auto-generated QR login URL (never pops desktop browser).")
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

        const setupPrompt = await maybeRequire115DefaultFolderSetup(
          Boolean(args.targetCid?.trim()),
          args.remoteAccess,
          true
        );
        if (setupPrompt) return setupPrompt;

        const activeCfg = getActiveConfig();
        const result = await pan115Adapter.addOfflineTasks({
          urls,
          targetCid: args.targetCid ?? activeCfg.pan115DefaultCid,
          confirmedManualReview: args.confirmedManualReview
        });
        const safeResult = redactUnknown(result);
        if (!safeResult.ok && is115AuthFailureCode(safeResult.errorCode)) {
          const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
          return build115AuthResponse(safeResult, qrResult);
        }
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
      page: z.number().int().min(1).max(20).optional().describe("Page number (default 1)."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired, choose 'local' or 'tunnel' for the auto-generated QR login URL (never pops desktop browser).")
    },
    async (args) => {
      try {
        const result = await pan115Adapter.listOfflineTasks(args.page ?? 1);
        const safeResult = redactUnknown(result);
        if (!safeResult.ok && is115AuthFailureCode(safeResult.errorCode)) {
          const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
          return build115AuthResponse(safeResult, qrResult);
        }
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

  // Tool 3g: List 115 Cloud Drive Folders (read-only) (REQ-19)
  server.tool(
    "list_115_folders",
    "List real subfolders inside the user's 115 cloud drive (defaults to root cid=0) and report the saved default root folder. Auto-returns a QR login URL (openBrowser: false) if unauthenticated.",
    {
      parentCid: z
        .string()
        .regex(/^\d+$/, "parentCid must contain digits only")
        .optional()
        .describe("Parent folder cid (defaults to '0')."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired, choose 'local' or 'tunnel' for the auto-generated QR login URL.")
    },
    async (args) => {
      try {
        const listed = await pan115Adapter.listSubfolders(args.parentCid ?? "0");
        const safeListed = redactUnknown(listed);
        if (!safeListed.ok && is115AuthFailureCode(safeListed.errorCode)) {
          const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
          return build115AuthResponse(safeListed, qrResult);
        }
        const activeCfg = getActiveConfig();
        const payload = {
          ...safeListed,
          defaultFolder: {
            configured: activeCfg.pan115RootConfigured,
            cid: activeCfg.pan115DefaultCid,
            label: activeCfg.pan115DefaultFolderLabel ?? "/"
          }
        };
        return {
          isError: !safeListed.ok,
          content: [{ type: "text", text: redactString(JSON.stringify(payload, null, 2)) }],
          structuredContent: payload as unknown as Record<string, unknown>
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: redactString(`115 folder list error: ${(err as Error).message}`) }]
        };
      }
    }
  );

  // Tool 3h: Persist One-Time 115 Default Root Folder (REQ-19)
  server.tool(
    "set_115_default_folder",
    "Persist the user's chosen 115 default root folder (existing cid OR create a dedicated folder name) in non-secret config.json so future transfers land there silently without re-asking.",
    {
      cid: z
        .string()
        .regex(/^\d+$/, "cid must contain digits only")
        .optional()
        .describe("Existing 115 folder cid to use as default root ('0' for drive root)."),
      folderLabel: z
        .string()
        .max(120)
        .optional()
        .describe("Human-readable label for the selected folder (e.g. '/追剧' or '/电影')."),
      createFolderName: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("Optional new folder name to create/reuse under parentCid and set as default root."),
      parentCid: z
        .string()
        .regex(/^\d+$/, "parentCid must contain digits only")
        .optional()
        .describe("Parent folder cid when creating createFolderName (default '0')."),
      remoteAccess: z
        .enum(["local", "tunnel"])
        .optional()
        .describe("If 115 auth is missing/expired when creating a folder, choose 'local' or 'tunnel' for auto-QR.")
    },
    async (args) => {
      try {
        const activeCfg = getActiveConfig();
        if (!activeCfg.dataDir) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "当前未配置数据目录（PLUGIN_DATA / STARFIRE_DATA_DIR），无法持久化默认 115 目录偏好。"
              }
            ]
          };
        }

        let targetCid = args.cid?.trim();
        let label = args.folderLabel?.trim();

        if (label && redactString(label) !== label) {
          return {
            isError: true,
            content: [{ type: "text", text: "拒绝保存：folderLabel 包含疑似敏感凭证信息。" }]
          };
        }

        if (args.createFolderName !== undefined) {
          const rawName = args.createFolderName.trim();
          if (rawName.includes("/") || rawName.includes("\\")) {
            return {
              isError: true,
              content: [{ type: "text", text: "createFolderName 仅支持单个文件夹名称，不允许包含 `/` 或 `\\`。" }]
            };
          }
          if (redactString(rawName) !== rawName) {
            return {
              isError: true,
              content: [{ type: "text", text: "拒绝创建：createFolderName 包含疑似敏感凭证信息。" }]
            };
          }
          const safeFolderName = sanitize115FolderName(rawName);
          if (!safeFolderName) {
            return {
              isError: true,
              content: [{ type: "text", text: `无效的文件夹名称：${rawName}` }]
            };
          }
          const ensured = await pan115Adapter.ensureFolderPath(
            safeFolderName,
            args.parentCid ?? "0"
          );
          const safeEnsured = redactUnknown(ensured);
          if (!safeEnsured.ok) {
            if (is115AuthFailureCode(safeEnsured.errorCode)) {
              const qrResult = await maybeAutoStart115QrLogin(args.remoteAccess);
              return build115AuthResponse(safeEnsured, qrResult);
            }
            return {
              isError: true,
              content: [{ type: "text", text: redactString(safeEnsured.message) }]
            };
          }
          targetCid = safeEnsured.targetCid;
          label = label || safeEnsured.normalizedPath;
        }

        if (!targetCid || !/^\d+$/.test(targetCid)) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "请提供有效的数字目录 cid，或提供 createFolderName 创建新目录。"
              }
            ]
          };
        }

        const finalLabel = label || (targetCid === "0" ? "/" : `cid:${targetCid}`);
        updateRuntimeFileConfig(activeCfg.dataDir, {
          pan115RootConfigured: true,
          pan115DefaultCid: targetCid,
          pan115DefaultFolderLabel: finalLabel
        });

        const payload = {
          ok: true,
          pan115RootConfigured: true,
          pan115DefaultCid: targetCid,
          pan115DefaultFolderLabel: finalLabel,
          message: `已永久保存 115 默认存储根目录：${finalLabel} (cid=${targetCid})。后续转存将直接存入该目录，不再重复询问。`
        };
        return {
          content: [{ type: "text", text: redactString(JSON.stringify(payload, null, 2)) }],
          structuredContent: payload as unknown as Record<string, unknown>
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: redactString(`Failed to save 115 default folder: ${(err as Error).message}`)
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
          pansouMode: activeCfg.pansouMode,
          pansouConfigured:
            activeCfg.pansouMode === "managed" ||
            Boolean(activeCfg.pansouBaseUrl) ||
            activeCfg.customSearchProviders.length > 0,
          pansouBaseUrl: activeCfg.pansouBaseUrl ?? null,
          usingDemoMode: activeCfg.pansouMode === "demo",
          managedPanSou: managedPanSouRunner.getStatus(activeCfg),
          directMagnetProvidersEnabled:
            activeCfg.pansouMode !== "demo" && activeCfg.enableDirectMagnetProviders,
          defaultSourceFilter: activeCfg.defaultSourceFilter ?? null,
          pansouChannelsCount: activeCfg.pansouChannels?.length ?? 0,
          nicheProviderEnabled: config.enableNicheProvider,
          bangumiUserAgent: config.bangumiUserAgent
        },
        pan115Auth: {
          cookieConfigured: secretStatus.PAN115_COOKIE.configured,
          openApiConfigured: secretStatus.PAN115_ACCESS_TOKEN.configured,
          qrLoginSession: pan115AuthManager.getStatus().status
        },
        pan115Storage: {
          rootConfigured: activeCfg.pan115RootConfigured,
          defaultCid: activeCfg.pan115DefaultCid,
          defaultFolderLabel: activeCfg.pan115DefaultFolderLabel ?? "/"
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
    managedPanSouRunner,
    pan115Adapter,
    pan115AuthManager,
    baiduAdapter,
    seriesFolderStore,
    secretStore,
    config
  };
}
