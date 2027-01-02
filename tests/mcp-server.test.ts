import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createMediaFinderServer } from "../src/server.js";
import { MemorySecretStore } from "../src/security/keychain.js";
import { MCP_APP_MIME_TYPE, RESULTS_CARD_RESOURCE_URI } from "../src/ui/card-html.js";

describe("REQ-05, REQ-06, REQ-07, REQ-15, REQ-16: MCP Server protocol, auto-QR, season packs & redaction", () => {
  it("lists all 12 tools and 1 MCP App UI resource, executes search, auto-returns QR link (openBrowser:false) on missing auth, and renders HTML card", async () => {
    const secretStore = new MemorySecretStore({
      TMDB_API_KEY: "top-secret-tmdb-key-do-not-leak"
    });
    let openBrowserCalls = 0;

    const { server, pan115AuthManager } = createMediaFinderServer({
      config: loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
      secretStore,
      openBrowserImpl: async () => {
        openBrowserCalls += 1;
        return true;
      },
      startTunnelImpl: async () => ({
        publicOrigin: "https://mcp-tunnel-test-1.app.lhr.life",
        stop: async () => {}
      }),
      fetchImpl: async (url: string) => {
        if (url.includes("qrcodeapi.115.com/api/1.0/")) {
          return new Response(
            JSON.stringify({
              state: 1,
              data: { uid: "mcp-qr-1", time: 1, sign: "sig1", qrcode: "https://115.com/scan/dg-mcp-qr-1" }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.includes("qrcodeapi.115.com/get/status/")) {
          return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        if (url.includes("api.themoviedb.org")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 693134,
                  title: "沙丘2",
                  original_title: "Dune: Part Two",
                  release_date: "2024-02-27",
                  overview: "保罗·厄崔迪与弗雷曼人联手踏上复仇之路。",
                  vote_average: 8.3
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      }
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "starfire-test-client", version: "1.0.0" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "add_115_offline_task",
        "check_115_qr_login",
        "check_adapter_status",
        "list_115_folders",
        "list_115_offline_tasks",
        "resolve_media_metadata",
        "save_115_season_pack",
        "save_115_share_link",
        "search_media_resources",
        "set_115_default_folder",
        "start_115_qr_login",
        "transfer_to_baidu"
      ]);

      const resourcesRes = await client.listResources();
      expect(resourcesRes.resources.some((r) => r.uri === RESULTS_CARD_RESOURCE_URI)).toBe(true);

      // Search in deterministic demo mode -> verify CLI Markdown + MCP App metadata
      const searchRes = await client.callTool({
        name: "search_media_resources",
        arguments: { query: "沙丘2 2024 4K 双语 电影" }
      });

      const firstContent = (searchRes.content as Array<{ type: string; text: string }>)[0];
      expect(firstContent?.text).toContain("沙丘2");
      expect(firstContent?.text).toContain("| # | 来源 | 资源标题 |");
      expect(firstContent?.text).toContain("候选引用索引");
      expect(firstContent?.text).toContain("https://115.com/s/");
      expect(firstContent?.text).toContain("CLI 快捷操作");
      expect((searchRes._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
        RESULTS_CARD_RESOURCE_URI
      );

      // Read MCP App UI HTML card resource and EXECUTE embedded <script> in node:vm (regression for TDZ ReferenceError)
      const cardRes = await client.readResource({ uri: RESULTS_CARD_RESOURCE_URI });
      const cardContent = cardRes.contents[0] as { mimeType?: string; text?: string };
      expect(cardContent.mimeType).toBe(MCP_APP_MIME_TYPE);
      const htmlText = cardContent.text ?? "";
      expect(htmlText).toContain("Starfire MCP App");
      expect(htmlText).toContain("沙丘2");
      expect(htmlText).toContain("推送 115 离线下载");
      expect(htmlText).toContain("转存至百度网盘");
      expect(htmlText).toContain("转存 115 分享");

      const scriptMatch = htmlText.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch?.[1]).toBeDefined();
      const fakeRoot = {
        innerHTML: "",
        querySelectorAll: () => []
      };
      const fakeWindow: Record<string, unknown> = {
        addEventListener: () => {},
        parent: null
      };
      fakeWindow.parent = fakeWindow;
      runInNewContext(scriptMatch![1]!, {
        window: fakeWindow,
        document: {
          getElementById: (id: string) => (id === "app" ? fakeRoot : null)
        },
        navigator: { clipboard: { writeText: async () => {} } }
      });
      // Verify script rendered all 3 candidate types (pan115, magnet, baidu) cleanly without throwing
      expect(fakeRoot.innerHTML).toContain("转存 115 分享");
      expect(fakeRoot.innerHTML).toContain("推送 115 离线下载");
      expect(fakeRoot.innerHTML).toContain("转存至百度网盘");
      // Ensure pan115 card renders save_115_share_link action plus exactly 1 copy button
      const pan115Article = fakeRoot.innerHTML.match(/<article class="item-card">[\s\S]*?pan115[\s\S]*?<\/article>/)?.[0] ?? "";
      expect(pan115Article).toContain('data-action="pan115-share"');
      expect((pan115Article.match(/data-action="copy"/g) ?? []).length).toBe(1);

      // Check adapter status -> never leaks actual secret values
      const statusRes = await client.callTool({
        name: "check_adapter_status",
        arguments: {}
      });
      const statusText = (statusRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(statusText).toContain('"TMDB_API_KEY"');
      expect(statusText).toContain('"configured": true');
      expect(statusText).not.toContain("top-secret-tmdb-key-do-not-leak");

      // Check 115 QR login status & save_115_share_link missing-credential path over MCP protocol
      const qrCheckRes = await client.callTool({
        name: "check_115_qr_login",
        arguments: {}
      });
      const qrCheckText = (qrCheckRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(qrCheckText).toContain('"status": "idle"');
      expect(qrCheckText).toContain('"cookieConfigured": false');

      const shareRes = await client.callTool({
        name: "save_115_share_link",
        arguments: { shareUrl: "https://115cdn.com/s/sww09p036i1?password=GWEB" }
      });
      expect(shareRes.isError).toBe(true);
      const shareText = (shareRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(shareText).toContain("MISSING_CREDENTIALS");
      expect(shareText).toContain("未弹出浏览器");
      const firstQrUrl = (shareRes.structuredContent as { qrLogin?: { loginUrl?: string } })?.qrLogin?.loginUrl;
      expect(firstQrUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?s=/);
      expect(shareText).toContain(firstQrUrl!);
      expect(openBrowserCalls).toBe(0);

      // Second unauthenticated 115 call MUST reuse the exact same active QR session URL and still never open browser
      const listResAutoQr = await client.callTool({
        name: "list_115_offline_tasks",
        arguments: {}
      });
      expect(listResAutoQr.isError).toBe(true);
      const listText = (listResAutoQr.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(listText).toContain("已复用进行中的扫码链接");
      expect((listResAutoQr.structuredContent as { qrLogin?: { loginUrl?: string } })?.qrLogin?.loginUrl).toBe(
        firstQrUrl
      );
      expect(openBrowserCalls).toBe(0);

      // REQ-13: candidateIndex lookup on save_115_share_link, add_115_offline_task, transfer_to_baidu
      const structured = searchRes.structuredContent as {
        candidates: Array<{ index: number; id: string; sourceType: string; url: string }>;
      };
      const pan115Cand = structured.candidates.find((c) => c.sourceType === "pan115")!;
      const magnetCand = structured.candidates.find((c) => c.sourceType === "magnet")!;
      const baiduCand = structured.candidates.find((c) => c.sourceType === "baidu")!;

      // save_115_share_link by candidateIndex resolves pan115 share URL automatically (reaches MISSING_CREDENTIALS with resolved shareCode)
      const saveByIdx = await client.callTool({
        name: "save_115_share_link",
        arguments: { candidateIndex: pan115Cand.index }
      });
      expect(saveByIdx.isError).toBe(true);
      const saveByIdxText = (saveByIdx.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      const expectedShareCode = pan115Cand.url.split("/s/")[1]!.split("?")[0]!;
      expect(saveByIdxText).toContain("MISSING_CREDENTIALS");
      expect(saveByIdxText).toContain(`"shareCode": "${expectedShareCode}"`);

      // Conflicting candidateIndex + candidateId MUST fail (AND-semantics, no silent wrong-item transfer!)
      const conflictRef = await client.callTool({
        name: "save_115_share_link",
        arguments: { candidateIndex: pan115Cand.index, candidateId: magnetCand.id }
      });
      expect(conflictRef.isError).toBe(true);
      expect(
        (conflictRef.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("不匹配");

      // Calling add_115_offline_task with pan115 share candidateIndex guides to save_115_share_link
      const mismatchOffline = await client.callTool({
        name: "add_115_offline_task",
        arguments: { candidateIndex: pan115Cand.index }
      });
      expect(mismatchOffline.isError).toBe(true);
      expect(
        (mismatchOffline.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("save_115_share_link");

      // Calling add_115_offline_task with baidu candidateIndex MUST reject and guide to transfer_to_baidu
      const mismatchBaiduOffline = await client.callTool({
        name: "add_115_offline_task",
        arguments: { candidateIndex: baiduCand.index }
      });
      expect(mismatchBaiduOffline.isError).toBe(true);
      expect(
        (mismatchBaiduOffline.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("transfer_to_baidu");

      // Calling add_115_offline_task with magnet candidateIndex resolves magnet URL cleanly (reaches MISSING_CREDENTIALS, NOT INVALID_INPUT)
      const magnetByIdx = await client.callTool({
        name: "add_115_offline_task",
        arguments: { candidateIndex: magnetCand.index, confirmedManualReview: true }
      });
      expect(magnetByIdx.isError).toBe(true);
      expect(
        (magnetByIdx.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("MISSING_CREDENTIALS");

      // Calling save_115_share_link with magnet candidateIndex guides to add_115_offline_task
      const mismatchShare = await client.callTool({
        name: "save_115_share_link",
        arguments: { candidateIndex: magnetCand.index }
      });
      expect(mismatchShare.isError).toBe(true);
      expect(
        (mismatchShare.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("add_115_offline_task");

      // Calling transfer_to_baidu with baidu candidateId resolves shareUrl + extractCode ('sf88')
      const baiduById = await client.callTool({
        name: "transfer_to_baidu",
        arguments: { candidateId: baiduCand.id }
      });
      const baiduByIdText = (baiduById.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(baiduByIdText).toContain(baiduCand.url);
      expect(baiduByIdText).toContain("sf88");

      // Calling transfer_to_baidu with pan115 candidateIndex rejects mismatch
      const baiduMismatch = await client.callTool({
        name: "transfer_to_baidu",
        arguments: { candidateIndex: pan115Cand.index }
      });
      expect(baiduMismatch.isError).toBe(true);
      expect(
        (baiduMismatch.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("不是百度网盘分享链接");

      // Out-of-range candidateIndex returns clear error
      const outOfRange = await client.callTool({
        name: "save_115_share_link",
        arguments: { candidateIndex: 50 }
      });
      expect(outOfRange.isError).toBe(true);
      expect(
        (outOfRange.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("#50");

      // REQ-12: start_115_qr_login with remoteAccess='tunnel' over MCP protocol
      const tunnelStartRes = await client.callTool({
        name: "start_115_qr_login",
        arguments: { remoteAccess: "tunnel" }
      });
      expect(tunnelStartRes.isError).not.toBe(true);
      const tunnelText = (tunnelStartRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(tunnelText).toContain("https://mcp-tunnel-test-1.app.lhr.life/?s=");
      expect(tunnelText).toContain("一次性 HTTPS 临时隧道");
    } finally {
      await pan115AuthManager.closeActiveSession();
      await client.close();
      await server.close();
    }
  });

  it("redacts accidental BDUSS/STOKEN in upstream error messages before returning tool output", async () => {
    const secretStore = new MemorySecretStore({
      BAIDU_BDUSS: "LEAKY_BDUSS_SECRET_XYZ",
      BAIDU_STOKEN: "LEAKY_STOKEN_SECRET_ABC"
    });

    const { server } = createMediaFinderServer({
      secretStore,
      fetchImpl: async () => {
        throw new Error(
          "Simulated upstream failure leaking Cookie BDUSS=LEAKY_BDUSS_SECRET_XYZ; STOKEN=LEAKY_STOKEN_SECRET_ABC"
        );
      }
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "starfire-redaction-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: "transfer_to_baidu",
        arguments: {
          shareUrl: "https://pan.baidu.com/s/1SecretTest",
          extractCode: "9999"
        }
      });
      const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(text).toContain("BDUSS=[REDACTED]");
      expect(text).toContain("STOKEN=[REDACTED]");
      expect(text).not.toContain("LEAKY_BDUSS_SECRET_XYZ");
      expect(text).not.toContain("LEAKY_STOKEN_SECRET_ABC");

      // Empty-cache candidateIndex lookup before any search must return actionable guidance
      const noCacheRes = await client.callTool({
        name: "save_115_share_link",
        arguments: { candidateIndex: 1 }
      });
      expect(noCacheRes.isError).toBe(true);
      expect(
        (noCacheRes.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      ).toContain("没有可用的最近检索缓存");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("REQ-16 & REQ-17: organizes scattered TV episodes into seasonGroups, renders Season Pack UI card, and transfers pack to one 115 folder", async () => {
    const secretStore = new MemorySecretStore({
      TMDB_API_KEY: "test-tmdb-tv-key",
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });
    const receivedCids: string[] = [];

    const { server } = createMediaFinderServer({
      secretStore,
      providers: [
        {
          name: "mock-tv",
          async search() {
            return [
              {
                provider: "mock-tv",
                title: "三体 S01E01-E12 1080p 简中",
                url: "https://115.com/s/swep0112?password=aaaa",
                extractCode: "aaaa"
              },
              {
                provider: "mock-tv",
                title: "三体 S01E13-E24 1080p 简中",
                url: "https://115cdn.com/s/swep1324?password=bbbb",
                extractCode: "bbbb"
              }
            ];
          }
        }
      ],
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("api.themoviedb.org")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 108545,
                  name: "三体",
                  original_name: "Three-Body",
                  first_air_date: "2023-01-15",
                  overview: "地球文明与三体文明的首次接触。"
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
        }
        if (url.includes("/files/add")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          return new Response(
            JSON.stringify({ state: true, cid: body.get("cname") === "Season 01" ? "8802" : "8801" }),
            { status: 200 }
          );
        }
        if (url.includes("/files?") && url.includes("cid=8801")) {
          return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
        }
        if (url.includes("/share/snap")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: { shareinfo: { share_title: "三体分段" }, list: [{ fid: "701", n: "ep.mkv" }] }
            }),
            { status: 200 }
          );
        }
        if (url.includes("/share/receive")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          receivedCids.push(body.get("cid") ?? "");
          return new Response(JSON.stringify({ state: true }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "starfire-season-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const searchRes = await client.callTool({
        name: "search_media_resources",
        arguments: { query: "三体 第一季", mediaType: "tv", season: 1 }
      });
      const md = (searchRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(md).toContain("按季整理与一键打包方案");
      expect(md).toContain("/三体/Season 01");
      expect(md).toContain("season-01");

      const structured = searchRes.structuredContent as {
        seasonGroups: Array<{ packId: string; candidateIndices: number[] }>;
      };
      expect(structured.seasonGroups).toHaveLength(1);
      expect(structured.seasonGroups[0]?.candidateIndices).toHaveLength(2);

      // Verify MCP App HTML card renders the Season Pack section, escapes XSS, and exercises real click handler in node:vm
      const cardRes = await client.readResource({ uri: RESULTS_CARD_RESOURCE_URI });
      const htmlText = (cardRes.contents[0] as { text?: string }).text ?? "";
      const scriptMatch = htmlText.match(/<script>([\s\S]*?)<\/script>/);
      const postedMessages: Array<{ method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }> = [];
      const toastEl = { textContent: "", classList: { add: () => {} } };
      let seasonBtnHandler: (() => void) | null = null;
      const fakeRoot = {
        innerHTML: "",
        querySelectorAll: () => [
          {
            getAttribute: (attr: string) =>
              attr === "data-action" ? "pan115-season-pack" : attr === "data-pack-id" ? "season-01" : null,
            addEventListener: (_evt: string, fn: () => void) => {
              seasonBtnHandler = fn;
            }
          }
        ]
      };
      const fakeWindow: Record<string, unknown> = {
        addEventListener: () => {},
        parent: { postMessage: (msg: { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) => postedMessages.push(msg) }
      };
      runInNewContext(scriptMatch![1]!, {
        window: fakeWindow,
        document: {
          getElementById: (id: string) => (id === "app" ? fakeRoot : id === "status-toast" ? toastEl : null)
        },
        navigator: { clipboard: { writeText: async () => {} } }
      });
      expect(fakeRoot.innerHTML).toContain("一键转存整季至同目录");
      expect(fakeRoot.innerHTML).toContain('data-pack-id="season-01"');
      expect(seasonBtnHandler).not.toBeNull();
      seasonBtnHandler!();
      const callMsg = postedMessages.find((m) => m.method === "tools/call");
      expect(callMsg?.params?.name).toBe("save_115_season_pack");
      expect(callMsg?.params?.arguments?.folderPath).toBe("/三体/Season 01");
      expect(callMsg?.params?.arguments?.confirmedManualReview).toBeUndefined();

      // Reject explicit args.items with Baidu URL or high-risk .exe payload
      const badBaiduPack = await client.callTool({
        name: "save_115_season_pack",
        arguments: { folderPath: "/T/S01", items: [{ url: "https://pan.baidu.com/s/1abc", label: "ep1" }] }
      });
      expect(badBaiduPack.isError).toBe(true);
      expect((badBaiduPack.content as Array<{ type: string; text: string }>)[0]?.text ?? "").toContain("非 115 渠道");

      const badExePack = await client.callTool({
        name: "save_115_season_pack",
        arguments: { folderPath: "/T/S01", items: [{ url: "https://115.com/s/swbad", label: "播放器.exe" }] }
      });
      expect(badExePack.isError).toBe(true);
      expect((badExePack.content as Array<{ type: string; text: string }>)[0]?.text ?? "").toContain("高风险");

      // Execute save_115_season_pack by packId -> both scattered shares land in cid=8802
      const packRes = await client.callTool({
        name: "save_115_season_pack",
        arguments: { packId: "season-01" }
      });
      expect(packRes.isError).toBe(false);
      const packJson = JSON.parse(
        (packRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}"
      ) as { ok: boolean; targetCid: string; succeededCount: number; folderPath: string };
      expect(packJson.ok).toBe(true);
      expect(packJson.targetCid).toBe("8802");
      expect(packJson.folderPath).toBe("/三体/Season 01");
      expect(packJson.succeededCount).toBe(2);
      expect(receivedCids).toEqual(["8802", "8802"]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("REQ-15: auto-QR works for save_115_season_pack, add_115_offline_task, COOKIE_EXPIRED, local->tunnel switch, and pan115DefaultRemoteAccess='tunnel'", async () => {
    let openBrowserCalls = 0;
    const store = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });
    const { server, pan115AuthManager } = createMediaFinderServer({
      secretStore: store,
      config: {
        ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
        pansouBaseUrl: undefined,
        customSearchProviders: [],
        bangumiUserAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
        enableNicheProvider: false,
        pan115DefaultCid: "0",
        pan115RootConfigured: false,
        pan115DefaultRemoteAccess: "tunnel",
        baiduDefaultTargetPath: "/StarfireDownloads",
        metadataCacheTtlMs: 60000,
        httpTimeoutMs: 5000,
        pansouTimeoutMs: 5000,
        keychainServiceName: "test-svc"
      },
      openBrowserImpl: async () => {
        openBrowserCalls += 1;
        return true;
      },
      startTunnelImpl: async () => ({
        publicOrigin: "https://auto-qr-tunnel.app.lhr.life",
        stop: async () => {}
      }),
      fetchImpl: async (url: string) => {
        if (url.includes("qrcodeapi.115.com/api/1.0/")) {
          return new Response(
            JSON.stringify({ state: 1, data: { uid: "auto-qr-1", time: 1, sign: "sig", qrcode: "https://115.com/scan/dg-auto-1" } }),
            { status: 200 }
          );
        }
        if (url.includes("qrcodeapi.115.com/get/status/")) {
          return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
        }
        // Simulate expired cookie across 115 endpoints
        return new Response(JSON.stringify({ state: false, errno: 99, error: "请重新登录" }), { status: 200 });
      }
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "starfire-autoqr-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const seasonExpired = await client.callTool({
        name: "save_115_season_pack",
        arguments: { folderPath: "/T/S01", items: [{ url: "https://115.com/s/swtest1" }] }
      });
      expect(seasonExpired.isError).toBe(true);
      const tunnelUrl = (seasonExpired.structuredContent as { qrLogin?: { publicLoginUrl?: string; remoteAccess?: string } })?.qrLogin?.publicLoginUrl;
      expect(tunnelUrl).toMatch(/^https:\/\/auto-qr-tunnel\.app\.lhr\.life\/\?s=/);
      expect(openBrowserCalls).toBe(0);

      // Switching remoteAccess to 'local' starts a fresh local session instead of reusing tunnel session
      const offlineLocal = await client.callTool({
        name: "add_115_offline_task",
        arguments: { urls: ["magnet:?xt=urn:btih:1234567890abcdef"], remoteAccess: "local" }
      });
      expect(offlineLocal.isError).toBe(true);
      const localQr = (offlineLocal.structuredContent as { qrLogin?: { loginUrl?: string; remoteAccess?: string } })?.qrLogin;
      expect(localQr?.remoteAccess).toBe("local");
      expect(localQr?.loginUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?s=/);
      expect(openBrowserCalls).toBe(0);
    } finally {
      await pan115AuthManager.closeActiveSession();
      await client.close();
      await server.close();
    }
  });

  it("REQ-18 & REQ-19: prompts once for 115 default root folder, saves it immediately, and reuses existing series folder for '第2集之后' catch-up", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dataDir = mkdtempSync(join(tmpdir(), "starfire-v12-mcp-"));
    const receiveCalls: Array<{ cid: string; fileId: string }> = [];
    let folderAddCalls = 0;

    try {
      const store = new MemorySecretStore({
        TMDB_API_KEY: "test-tmdb-key",
        PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
      });
      const { server, pan115AuthManager } = createMediaFinderServer({
        secretStore: store,
        config: {
          ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
          dataDir,
          pansouBaseUrl: undefined,
          customSearchProviders: [],
          bangumiUserAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
          enableNicheProvider: false,
          pan115DefaultCid: "0",
          pan115RootConfigured: false,
          pan115DefaultFolderLabel: "/",
          pan115DefaultRemoteAccess: "local",
          baiduDefaultTargetPath: "/StarfireDownloads",
          metadataCacheTtlMs: 60000,
          httpTimeoutMs: 5000,
          pansouTimeoutMs: 5000,
          keychainServiceName: "test-svc"
        },
        providers: [
          {
            name: "mock-ongoing",
            async search() {
              return [
                {
                  provider: "mock-ongoing",
                  title: "三体 S01E01-E02 1080p",
                  url: "https://115.com/s/swep12?password=aaaa",
                  extractCode: "aaaa"
                },
                {
                  provider: "mock-ongoing",
                  title: "三体 更新至4集 1080p",
                  url: "https://115.com/s/swep14?password=bbbb",
                  extractCode: "bbbb"
                }
              ];
            }
          }
        ],
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("api.themoviedb.org")) {
            return new Response(
              JSON.stringify({
                results: [
                  { id: 108545, name: "三体", original_name: "Three-Body", first_air_date: "2023-01-15", overview: "" }
                ]
              }),
              { status: 200 }
            );
          }
          if (url.includes("/files?") && url.includes("cid=0")) {
            return new Response(
              JSON.stringify({ state: true, data: [{ cid: "900", n: "追剧" }, { cid: "901", n: "电影" }] }),
              { status: 200 }
            );
          }
          if (url.includes("/files?") && url.includes("cid=900")) {
            return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
          }
          if (url.includes("/files?") && url.includes("cid=910")) {
            return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
          }
          if (url.includes("/files?") && url.includes("cid=920")) {
            return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
          }
          if (url.includes("/files/add")) {
            folderAddCalls += 1;
            const cname = new URLSearchParams(String(init?.body ?? "")).get("cname");
            return new Response(
              JSON.stringify({ state: true, cid: cname === "Season 01" ? "920" : "910" }),
              { status: 200 }
            );
          }
          if (url.includes("/share/snap") && url.includes("swep12")) {
            return new Response(
              JSON.stringify({
                state: true,
                data: {
                  count: 2,
                  list: [
                    { fid: "101", n: "Three.Body.S01E01.mkv" },
                    { fid: "102", n: "Three.Body.S01E02.mkv" }
                  ]
                }
              }),
              { status: 200 }
            );
          }
          if (url.includes("/share/snap") && url.includes("swep14")) {
            return new Response(
              JSON.stringify({
                state: true,
                data: {
                  count: 4,
                  list: [
                    { fid: "201", n: "Three.Body.S01E01.mkv" },
                    { fid: "202", n: "Three.Body.S01E02.mkv" },
                    { fid: "203", n: "Three.Body.S01E03.mkv" },
                    { fid: "204", n: "Three.Body.S01E04.mkv" }
                  ]
                }
              }),
              { status: 200 }
            );
          }
          if (url.includes("/share/receive")) {
            const body = new URLSearchParams(String(init?.body ?? ""));
            receiveCalls.push({ cid: body.get("cid") ?? "", fileId: body.get("file_id") ?? "" });
            return new Response(JSON.stringify({ state: true }), { status: 200 });
          }
          return new Response("{}", { status: 404 });
        }
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "starfire-v12-test", version: "1.0.0" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        // 1. Initial transfer before default root folder is configured -> returns NEEDS_DEFAULT_FOLDER_SETUP with real root folders
        const firstSearch = await client.callTool({
          name: "search_media_resources",
          arguments: { query: "三体 第一季" }
        });
        expect((firstSearch.content as Array<{ text: string }>)[0]?.text ?? "").toContain("season-01");

        const needsSetup = await client.callTool({
          name: "save_115_season_pack",
          arguments: { packId: "season-01" }
        });
        expect(needsSetup.isError).toBe(false);
        const setupJson = needsSetup.structuredContent as {
          code?: string;
          rootFolders?: Array<{ cid: string; name: string }>;
        };
        expect(setupJson.code).toBe("NEEDS_DEFAULT_FOLDER_SETUP");
        expect(setupJson.rootFolders?.map((f) => f.name)).toEqual(["追剧", "电影"]);

        // 2. list_115_folders exposes current default folder status cleanly
        const listFoldersRes = await client.callTool({ name: "list_115_folders", arguments: {} });
        expect((listFoldersRes.structuredContent as { defaultFolder?: { configured: boolean } })?.defaultFolder?.configured).toBe(false);

        // 3. User chooses /追剧 (cid=900) once via set_115_default_folder -> saved immediately without restart
        const setRes = await client.callTool({
          name: "set_115_default_folder",
          arguments: { cid: "900", folderLabel: "/追剧" }
        });
        expect(setRes.isError).not.toBe(true);
        expect((setRes.structuredContent as { pan115RootConfigured?: boolean; pan115DefaultCid?: string })?.pan115RootConfigured).toBe(true);
        expect((setRes.structuredContent as { pan115DefaultCid?: string })?.pan115DefaultCid).toBe("900");

        // 4. First transfer now proceeds silently without re-asking, creates /追剧/三体/Season 01 (cid=920)
        const firstTransfer = await client.callTool({
          name: "save_115_season_pack",
          arguments: { packId: "season-01" }
        });
        expect(firstTransfer.isError).toBe(false);
        const ftJson = firstTransfer.structuredContent as { ok: boolean; targetCid: string };
        expect(ftJson.ok).toBe(true);
        expect(ftJson.targetCid).toBe("920");
        expect(folderAddCalls).toBe(2);

        // 5. Weeks later: user asks for "三体 第2集之后 所有的内容" -> reuses cid=920, skips E01-E02, creates ZERO new folders!
        const catchupSearch = await client.callTool({
          name: "search_media_resources",
          arguments: { query: "三体 第2集之后 所有的内容" }
        });
        const catchupStruct = catchupSearch.structuredContent as {
          seasonGroups: Array<{
            packId: string;
            reusingExistingFolder?: boolean;
            existingTargetCid?: string;
            episodeFrom?: number;
            displayFolderPath?: string;
          }>;
        };
        expect(catchupStruct.seasonGroups[0]?.reusingExistingFolder).toBe(true);
        expect(catchupStruct.seasonGroups[0]?.existingTargetCid).toBe("920");
        expect(catchupStruct.seasonGroups[0]?.episodeFrom).toBe(3);
        expect(catchupStruct.seasonGroups[0]?.displayFolderPath).toBe("/追剧/三体/Season 01");

        const catchupTransfer = await client.callTool({
          name: "save_115_season_pack",
          arguments: { packId: "season-01" }
        });
        expect(catchupTransfer.isError).toBe(false);
        const ctJson = catchupTransfer.structuredContent as {
          ok: boolean;
          targetCid: string;
          reusedExistingCid?: boolean;
        };
        expect(ctJson.ok).toBe(true);
        expect(ctJson.targetCid).toBe("920");
        expect(ctJson.reusedExistingCid).toBe(true);
        expect(folderAddCalls).toBe(2); // NO duplicate folders created!
        // Catch-up call transferred ONLY file_ids 203,204 (E03,E04) into cid=920!
        expect(receiveCalls[receiveCalls.length - 1]).toEqual({ cid: "920", fileId: "203,204" });

        // F6: Reject invalid/nested/secret createFolderName & folderLabel; reject non-numeric existingTargetCid (F7)
        const dotCreate = await client.callTool({
          name: "set_115_default_folder",
          arguments: { createFolderName: "..." }
        });
        expect(dotCreate.isError).toBe(true);

        const nestedCreate = await client.callTool({
          name: "set_115_default_folder",
          arguments: { createFolderName: "追剧/子目录" }
        });
        expect(nestedCreate.isError).toBe(true);

        const secretLabel = await client.callTool({
          name: "set_115_default_folder",
          arguments: { cid: "0", folderLabel: "BDUSS=SECRET_LEAK_123" }
        });
        expect(secretLabel.isError).toBe(true);

        const badExistingCid = await client.callTool({
          name: "save_115_season_pack",
          arguments: { existingTargetCid: "bad-cid", folderPath: "/T/S01", items: [{ url: "https://115.com/s/swep14" }] }
        });
        expect(badExistingCid.isError).toBe(true);

        // F1: Explicitly test stale CID recovery with non-root defaultCid=900 (/追剧) -> ZERO double-nesting (/追剧/追剧)!
        const createdParents: Array<{ pid: string | null; cname: string | null }> = [];
        const staleStore = new MemorySecretStore({
          TMDB_API_KEY: "test-tmdb-key",
          PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
        });
        const staleDir = mkdtempSync(join(tmpdir(), "starfire-stale-f1-"));
        try {
          const { server: s2, pan115AuthManager: m2 } = createMediaFinderServer({
            secretStore: staleStore,
            config: {
              ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
              dataDir: staleDir,
              pansouBaseUrl: undefined,
              customSearchProviders: [],
              bangumiUserAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
              enableNicheProvider: false,
              pan115DefaultCid: "900",
              pan115RootConfigured: true,
              pan115DefaultFolderLabel: "/追剧",
              pan115DefaultRemoteAccess: "local",
              baiduDefaultTargetPath: "/StarfireDownloads",
              metadataCacheTtlMs: 60000,
              httpTimeoutMs: 5000,
              pansouTimeoutMs: 5000,
              keychainServiceName: "test-svc"
            },
            providers: [
              {
                name: "mock-f1",
                async search() {
                  return [{ provider: "mock-f1", title: "三体 合集", url: "https://115.com/s/swf1?password=abcd", extractCode: "abcd" }];
                }
              }
            ],
            fetchImpl: async (url: string, init?: RequestInit) => {
              if (url.includes("api.themoviedb.org")) {
                return new Response(JSON.stringify({ results: [{ id: 108545, name: "三体", original_name: "Three-Body", first_air_date: "2023-01-15", overview: "" }] }), { status: 200 });
              }
              if (url.includes("/files?") && url.includes("cid=920")) {
                return new Response(JSON.stringify({ state: false, errno: 50038, error: "目录不存在" }), { status: 200 });
              }
              if (url.includes("/files?")) {
                return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
              }
              if (url.includes("/files/add")) {
                const b = new URLSearchParams(String(init?.body ?? ""));
                createdParents.push({ pid: b.get("pid"), cname: b.get("cname") });
                return new Response(JSON.stringify({ state: true, cid: b.get("cname") === "Season 01" ? "952" : "951" }), { status: 200 });
              }
              if (url.includes("/share/snap")) {
                return new Response(JSON.stringify({ state: true, data: { count: 1, list: [{ fid: "301", n: "Three.Body.S01E05.mkv" }] } }), { status: 200 });
              }
              if (url.includes("/share/receive")) {
                return new Response(JSON.stringify({ state: true }), { status: 200 });
              }
              return new Response("{}", { status: 404 });
            }
          });
          const [cT2, sT2] = InMemoryTransport.createLinkedPair();
          const c2 = new Client({ name: "starfire-f1-client", version: "1.0.0" });
          await Promise.all([s2.connect(sT2), c2.connect(cT2)]);
          try {
            await c2.callTool({ name: "search_media_resources", arguments: { query: "三体 第一季" } });
            // Pass stale cid=920 + full display path -> MUST strip /追剧 and create /三体/Season 01 directly under pid=900!
            const staleSave = await c2.callTool({
              name: "save_115_season_pack",
              arguments: {
                existingTargetCid: "920",
                folderPath: "/追剧/三体/Season 01",
                items: [{ url: "https://115.com/s/swf1?password=abcd", label: "分享合集" }]
              }
            });
            expect(staleSave.isError).toBe(false);
            expect(createdParents).toEqual([
              { pid: "900", cname: "三体" },
              { pid: "951", cname: "Season 01" }
            ]);
          } finally {
            await m2.closeActiveSession();
            await c2.close();
            await s2.close();
          }
          // F13: Episode 5 extracted from itemNames even though item.label had no episode number!
          const { SeriesFolderStore } = await import("../src/storage/series-folders.js");
          const savedRec = new SeriesFolderStore(staleDir).find({ externalId: "tmdb:tv:108545", seriesTitle: "三体", seasonNumber: 1 });
          expect(savedRec?.transferredEpisodes).toEqual([5]);
          expect(savedRec?.relativeFolderPath).toBe("/三体/Season 01");
          expect(savedRec?.folderPath).toBe("/追剧/三体/Season 01");
        } finally {
          rmSync(staleDir, { recursive: true, force: true });
        }

        // F3: Open API-only add_115_offline_task succeeds even when dataDir is set and pan115RootConfigured=false
        const oaDir = mkdtempSync(join(tmpdir(), "starfire-oa-f3-"));
        try {
          const oaStore = new MemorySecretStore({ PAN115_ACCESS_TOKEN: "oa-token-only" });
          const { server: s3, pan115AuthManager: m3 } = createMediaFinderServer({
            secretStore: oaStore,
            config: {
              ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
              dataDir: oaDir,
              pansouBaseUrl: undefined,
              customSearchProviders: [],
              bangumiUserAgent: "starfire-dev/starfire-media-finder/1.0.0 (https://example.com)",
              enableNicheProvider: false,
              pan115DefaultCid: "0",
              pan115RootConfigured: false,
              pan115DefaultFolderLabel: "/",
              pan115DefaultRemoteAccess: "local",
              baiduDefaultTargetPath: "/StarfireDownloads",
              metadataCacheTtlMs: 60000,
              httpTimeoutMs: 5000,
              pansouTimeoutMs: 5000,
              keychainServiceName: "test-svc"
            },
            fetchImpl: async (url: string) => {
              if (url.includes("/open/offline/add_task_urls")) {
                return new Response(JSON.stringify({ state: true, data: [{ state: true, task_id: "oa-task-1" }] }), { status: 200 });
              }
              return new Response("{}", { status: 404 });
            }
          });
          const [cT3, sT3] = InMemoryTransport.createLinkedPair();
          const c3 = new Client({ name: "starfire-f3-client", version: "1.0.0" });
          await Promise.all([s3.connect(sT3), c3.connect(cT3)]);
          try {
            const oaRes = await c3.callTool({
              name: "add_115_offline_task",
              arguments: { urls: ["magnet:?xt=urn:btih:1234567890abcdef"] }
            });
            expect(oaRes.isError).toBe(false);
            expect((oaRes.content as Array<{ text: string }>)[0]?.text ?? "").toContain("oa-task-1");
          } finally {
            await m3.closeActiveSession();
            await c3.close();
            await s3.close();
          }
        } finally {
          rmSync(oaDir, { recursive: true, force: true });
        }
      } finally {
        await pan115AuthManager.closeActiveSession();
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("REQ-21: routes multi-season Re:Zero shares into distinct Season 01/02/04 folders via packIds, auto-partition, and prevents Season-01 CID hijack", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dataDir = mkdtempSync(join(tmpdir(), "starfire-req21-"));
    try {
      const store = new MemorySecretStore({
        PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
      });
      const foldersByParent = new Map<string, Array<{ cid: string; name: string }>>([
        ["900", []]
      ]);
      const cidToPath = new Map<string, string>([["900", "/追剧"]]);
      let nextCid = 1001;
      const receivedByShare = new Map<string, string>();

      const { server, pan115AuthManager } = createMediaFinderServer({
        secretStore: store,
        config: {
          ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
          dataDir,
          pan115DefaultCid: "900",
          pan115RootConfigured: true,
          pan115DefaultFolderLabel: "/追剧"
        },
        providers: [
          {
            name: "mock-rezero",
            async search() {
              return [
                {
                  provider: "mock-rezero",
                  title: "Re:从零开始的异世界生活 第一季 1080p",
                  url: "https://115.com/s/swrez01?password=aaaa",
                  extractCode: "aaaa",
                  sourceType: "pan115"
                },
                {
                  provider: "mock-rezero",
                  title: "Re:从零开始的异世界生活 第二期 全集",
                  url: "https://115.com/s/swrez02?password=bbbb",
                  extractCode: "bbbb",
                  sourceType: "pan115"
                },
                {
                  provider: "mock-rezero",
                  title: "Re:从零开始的异世界生活 收藏合集",
                  url: "https://115.com/s/swrez04?password=dddd",
                  extractCode: "dddd",
                  sourceType: "pan115"
                }
              ];
            }
          }
        ],
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("api.bgm.tv")) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 140001,
                    type: 2,
                    name: "Re:ゼロから始める異世界生活",
                    name_cn: "Re：从零开始的异世界生活",
                    date: "2016-04-04",
                    eps: 25
                  }
                ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          if (url.includes("webapi.115.com/share/snap")) {
            const parsed = new URL(url);
            const code = parsed.searchParams.get("share_code") ?? "";
            const nameMap: Record<string, string> = {
              swrez01: "Re：从零开始的异世界生活 第一季",
              swrez02: "Re：从零开始的异世界生活 第二期",
              swrez04: "[DBD-Raws][Re: 从零开始的异世界生活 第四季][01-19TV全集+SP]"
            };
            const folderName = nameMap[code] ?? code;
            return new Response(
              JSON.stringify({
                state: true,
                data: {
                  shareinfo: { share_title: folderName },
                  count: 1,
                  list: [{ cid: `fid_${code}`, n: folderName, s: 1024 * 1024 }]
                }
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          if (url.includes("webapi.115.com/files/add")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const pid = params.get("pid") ?? "0";
            const cname = params.get("cname") ?? "";
            const list = foldersByParent.get(pid) ?? [];
            const newCid = String(nextCid++);
            list.push({ cid: newCid, name: cname });
            foldersByParent.set(pid, list);
            foldersByParent.set(newCid, []);
            cidToPath.set(newCid, `${cidToPath.get(pid) ?? ""}/${cname}`);
            return new Response(JSON.stringify({ state: true, cid: newCid }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          if (url.includes("webapi.115.com/files")) {
            const parsed = new URL(url);
            const cid = parsed.searchParams.get("cid") ?? "0";
            if (!cidToPath.has(cid)) {
              return new Response(JSON.stringify({ state: false, errno: 20003, error: "not found" }), {
                status: 200,
                headers: { "content-type": "application/json" }
              });
            }
            const children = (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name }));
            return new Response(JSON.stringify({ state: true, data: children }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          if (url.includes("webapi.115.com/share/receive")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const code = params.get("share_code") ?? "";
            const targetCid = params.get("cid") ?? "";
            receivedByShare.set(code, targetCid);
            return new Response(JSON.stringify({ state: true }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response("{}", { status: 404 });
        }
      });

      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "starfire-req21-client", version: "1.2.0" });
      await Promise.all([server.connect(sT), client.connect(cT)]);

      try {
        // 1. Search with real user prompt -> 3 distinct season packs
        const searchRes = await client.callTool({
          name: "search_media_resources",
          arguments: { query: "我想看Re:从零开始的异世界生活全部剧集 第一季到第四季" }
        });
        const sc = searchRes.structuredContent as {
          seasonGroups: Array<{ packId: string; recommendedFolderPath: string }>;
        };
        expect(sc.seasonGroups.map((g) => g.packId)).toEqual(["season-01", "season-02", "season-04"]);

        // 2. Multi-season save via packIds -> 3 separate 115 folders
        const multiRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: { packIds: ["season-01", "season-02", "season-04"] }
        });
        expect(multiRes.isError).toBe(false);
        const multiSc = multiRes.structuredContent as {
          multiSeason: boolean;
          succeededCount: number;
          seasonResults: Array<{ seasonNumber: number; targetCid: string; folderPath: string }>;
        };
        expect(multiSc.multiSeason).toBe(true);
        expect(multiSc.succeededCount).toBe(3);

        const cidS1 = receivedByShare.get("swrez01");
        const cidS2 = receivedByShare.get("swrez02");
        const cidS4 = receivedByShare.get("swrez04");
        expect(cidS1 && cidS2 && cidS4).toBeTruthy();
        expect(new Set([cidS1, cidS2, cidS4]).size).toBe(3);
        expect(cidToPath.get(cidS1!)).toBe("/追剧/Re 从零开始的异世界生活/Season 01");
        expect(cidToPath.get(cidS2!)).toBe("/追剧/Re 从零开始的异世界生活/Season 02");
        expect(cidToPath.get(cidS4!)).toBe("/追剧/Re 从零开始的异世界生活/Season 04");

        // 3. Explicit items pointing at Season 04 must NEVER be hijacked to remembered Season 01 CID
        receivedByShare.clear();
        const explicitS4Res = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            folderPath: "/Re 从零开始的异世界生活/Season 04",
            items: [
              {
                url: "https://115.com/s/swrez04?password=dddd",
                extractCode: "dddd",
                label: "[DBD-Raws][Re: 从零开始的异世界生活 第四季][01-19TV全集+SP]"
              }
            ]
          }
        });
        expect(explicitS4Res.isError).toBe(false);
        expect(receivedByShare.get("swrez04")).toBe(cidS4);
        expect(receivedByShare.get("swrez04")).not.toBe(cidS1);

        // 4. Mixed-season candidateIndices with wrong folderPath='/.../Season 01' auto-partitions per season
        receivedByShare.clear();
        const autoRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            candidateIndices: [1, 2, 3],
            folderPath: "/Re 从零开始的异世界生活/Season 01"
          }
        });
        expect(autoRes.isError).toBe(false);
        expect(receivedByShare.get("swrez01")).toBe(cidS1);
        expect(receivedByShare.get("swrez02")).toBe(cidS2);
        expect(receivedByShare.get("swrez04")).toBe(cidS4);

        // 5. Cycle 12 M5: passing Season 01 existingTargetCid with Season 04 item must NOT hijack or corrupt store!
        receivedByShare.clear();
        const hijackAttempt = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            folderPath: "/Re 从零开始的异世界生活",
            existingTargetCid: cidS1,
            items: [
              {
                url: "https://115.com/s/swrez04?password=dddd",
                extractCode: "dddd",
                label: "[DBD-Raws][Re: 从零开始的异世界生活 第四季]"
              }
            ]
          }
        });
        expect(hijackAttempt.isError).toBe(false);
        expect(receivedByShare.get("swrez04")).toBe(cidS4);
        expect(receivedByShare.get("swrez04")).not.toBe(cidS1);

        // 6. Cycle 12 M5: explicit packId=season-04 + wrong folderPath=Season 01 + existingTargetCid=cidS4 must reject
        const conflictRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            packId: "season-04",
            folderPath: "/Re 从零开始的异世界生活/Season 01",
            existingTargetCid: cidS4
          }
        });
        expect(conflictRes.isError).toBe(true);
        expect((conflictRes.content as Array<{ text: string }>)[0]?.text ?? "").toContain("不匹配");

        // 7. Cycle 12 H2: after worker restart (no lastSearchResult), '/追剧/进击的巨人/Season 04' must NOT record seriesTitle='追剧'
        const { readFileSync } = await import("node:fs");
        const { join: pathJoin } = await import("node:path");
        const { server: restartedSrv, pan115AuthManager: restartedMgr } = createMediaFinderServer({
          secretStore: store,
          config: {
            ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
            dataDir,
            pan115DefaultCid: "900",
            pan115RootConfigured: true,
            pan115DefaultFolderLabel: "/追剧"
          },
          fetchImpl: async (url: string, init?: RequestInit) => {
            if (url.includes("webapi.115.com/share/snap")) {
              return new Response(
                JSON.stringify({
                  state: true,
                  data: { shareinfo: { share_title: "进击的巨人 第四季" }, count: 1, list: [{ cid: "f_aot4", n: "进击的巨人 第四季", s: 100 }] }
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            if (url.includes("webapi.115.com/files/add")) {
              const params = new URLSearchParams(String(init?.body ?? ""));
              const pid = params.get("pid") ?? "0";
              const cname = params.get("cname") ?? "";
              const list = foldersByParent.get(pid) ?? [];
              const newCid = String(nextCid++);
              list.push({ cid: newCid, name: cname });
              foldersByParent.set(pid, list);
              foldersByParent.set(newCid, []);
              cidToPath.set(newCid, `${cidToPath.get(pid) ?? ""}/${cname}`);
              return new Response(JSON.stringify({ state: true, cid: newCid }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (url.includes("webapi.115.com/files")) {
              const cid = new URL(url).searchParams.get("cid") ?? "0";
              const children = (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name }));
              return new Response(JSON.stringify({ state: true, data: children }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (url.includes("webapi.115.com/share/receive")) {
              return new Response(JSON.stringify({ state: true }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return new Response("{}", { status: 404 });
          }
        });
        const [rCT, rST] = InMemoryTransport.createLinkedPair();
        const rClient = new Client({ name: "restarted-h2", version: "1.2.0" });
        await Promise.all([restartedSrv.connect(rST), rClient.connect(rCT)]);
        try {
          const restartedRes = await rClient.callTool({
            name: "save_115_season_pack",
            arguments: {
              folderPath: "/追剧/进击的巨人/Season 04",
              items: [{ url: "https://115.com/s/swaot4?password=zzzz", extractCode: "zzzz", label: "进击的巨人 第四季" }]
            }
          });
          expect(restartedRes.isError).toBe(false);
          const stored = JSON.parse(readFileSync(pathJoin(dataDir, "series-folders.json"), "utf8")) as {
            entries: Array<{ seriesTitle: string; seasonNumber: number; folderPath: string }>;
          };
          expect(stored.entries.some((e) => e.seriesTitle === "追剧")).toBe(false);
          expect(stored.entries.some((e) => e.seriesTitle === "进击的巨人" && e.seasonNumber === 4)).toBe(true);
        } finally {
          await restartedMgr.closeActiveSession();
          await rClient.close();
          await restartedSrv.close();
        }

        // 8. Cycle 12 H3: mid-batch COOKIE_EXPIRED across packIds reports completedSeasons & pendingSeasons
        let failSecondShare = false;
        const { server: midSrv, pan115AuthManager: midMgr } = createMediaFinderServer({
          secretStore: store,
          openBrowserImpl: async () => false,
          config: {
            ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
            dataDir,
            pan115DefaultCid: "900",
            pan115RootConfigured: true,
            pan115DefaultFolderLabel: "/追剧"
          },
          providers: [
            {
              name: "mock-h3",
              async search() {
                return [
                  { provider: "mock-h3", title: "测试番剧 第一季 1080p", url: "https://115.com/s/swh3s1?password=aaaa", extractCode: "aaaa", sourceType: "pan115" },
                  { provider: "mock-h3", title: "测试番剧 第二季 1080p", url: "https://115.com/s/swh3s2?password=bbbb", extractCode: "bbbb", sourceType: "pan115" },
                  { provider: "mock-h3", title: "测试番剧 第三季 1080p", url: "https://115.com/s/swh3s3?password=cccc", extractCode: "cccc", sourceType: "pan115" }
                ];
              }
            }
          ],
          fetchImpl: async (url: string, init?: RequestInit) => {
            if (url.includes("qrcodeapi.115.com/api/1.0/")) {
              return new Response(JSON.stringify({ state: 1, data: { uid: "h3-qr", time: 1, sign: "s", qrcode: "https://115.com/scan/h3" } }), { status: 200 });
            }
            if (url.includes("qrcodeapi.115.com/get/status/")) {
              return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
            }
            if (url.includes("webapi.115.com/share/snap")) {
              const code = new URL(url).searchParams.get("share_code") ?? "";
              if (code === "swh3s2" && failSecondShare) {
                return new Response(JSON.stringify({ state: false, errno: 99, error: "请重新登录" }), { status: 200 });
              }
              return new Response(
                JSON.stringify({ state: true, data: { shareinfo: { share_title: code }, count: 1, list: [{ cid: `f_${code}`, n: code, s: 100 }] } }),
                { status: 200 }
              );
            }
            if (url.includes("webapi.115.com/files/add")) {
              const params = new URLSearchParams(String(init?.body ?? ""));
              const pid = params.get("pid") ?? "0";
              const cname = params.get("cname") ?? "";
              const list = foldersByParent.get(pid) ?? [];
              const newCid = String(nextCid++);
              list.push({ cid: newCid, name: cname });
              foldersByParent.set(pid, list);
              foldersByParent.set(newCid, []);
              cidToPath.set(newCid, `${cidToPath.get(pid) ?? ""}/${cname}`);
              return new Response(JSON.stringify({ state: true, cid: newCid }), { status: 200 });
            }
            if (url.includes("webapi.115.com/files")) {
              const cid = new URL(url).searchParams.get("cid") ?? "0";
              return new Response(JSON.stringify({ state: true, data: (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name })) }), { status: 200 });
            }
            if (url.includes("webapi.115.com/share/receive")) {
              failSecondShare = true;
              return new Response(JSON.stringify({ state: true }), { status: 200 });
            }
            return new Response("{}", { status: 404 });
          }
        });
        const [mCT, mST] = InMemoryTransport.createLinkedPair();
        const mClient = new Client({ name: "mid-h3", version: "1.2.0" });
        await Promise.all([midSrv.connect(mST), mClient.connect(mCT)]);
        try {
          await mClient.callTool({ name: "search_media_resources", arguments: { query: "测试番剧 第一季到第三季" } });
          const midRes = await mClient.callTool({
            name: "save_115_season_pack",
            arguments: { packIds: ["season-01", "season-02", "season-03"] }
          });
          expect(midRes.isError).toBe(true);
          const midSc = midRes.structuredContent as {
            completedSeasons: Array<{ seasonNumber: number }>;
            pendingSeasons: Array<{ seasonNumber: number }>;
            qrLogin: { active: boolean };
          };
          expect(midSc.completedSeasons.map((c) => c.seasonNumber)).toEqual([1]);
          expect(midSc.pendingSeasons.map((p) => p.seasonNumber)).toEqual([2, 3]);
          expect(midSc.qrLogin.active).toBe(true);
          expect((midRes.content as Array<{ text: string }>)[0]?.text ?? "").toContain("已完成季别");
        } finally {
          await midMgr.closeActiveSession();
          await mClient.close();
          await midSrv.close();
        }

        // 9. Cycle 12 H1: 3-segment folderPath ('/影视/ReZero/Season 01') must NOT match '影视' against series alias at cid=0
        const h1Folders: Record<string, Array<{ cid: string; name: string }>> = {
          "0": [{ cid: "777", name: "Re:ゼロから始める異世界生活" }]
        };
        const h1Created: string[] = [];
        let h1NextCid = 800;
        const h1DataDir = mkdtempSync(join(tmpdir(), "starfire-h1-"));
        const { server: h1Srv, pan115AuthManager: h1Mgr } = createMediaFinderServer({
          secretStore: store,
          config: {
            ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
            dataDir: h1DataDir,
            pan115DefaultCid: "0",
            pan115RootConfigured: true,
            pan115DefaultFolderLabel: "/"
          },
          providers: [
            {
              name: "mock-h1",
              async search() {
                return [
                  {
                    provider: "mock-h1",
                    title: "Re:从零开始的异世界生活 第一季",
                    url: "https://115.com/s/swh1s1?password=aaaa",
                    extractCode: "aaaa",
                    sourceType: "pan115"
                  }
                ];
              }
            }
          ],
          fetchImpl: async (url: string, init?: RequestInit) => {
            if (url.includes("api.bgm.tv")) {
              return new Response(
                JSON.stringify({
                  data: [
                    {
                      id: 140001,
                      type: 2,
                      name: "Re:ゼロから始める異世界生活",
                      name_cn: "Re：从零开始的异世界生活",
                      date: "2016-04-04",
                      eps: 25
                    }
                  ]
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            if (url.includes("webapi.115.com/share/snap")) {
              return new Response(
                JSON.stringify({ state: true, data: { shareinfo: { share_title: "ReZero S1" }, count: 1, list: [{ cid: "f_h1", n: "ReZero S1", s: 100 }] } }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            if (url.includes("webapi.115.com/files/add")) {
              const params = new URLSearchParams(String(init?.body ?? ""));
              const pid = params.get("pid") ?? "0";
              const cname = params.get("cname") ?? "";
              h1Created.push(`${pid}:${cname}`);
              const cid = String(h1NextCid++);
              (h1Folders[pid] ??= []).push({ cid, name: cname });
              h1Folders[cid] = [];
              return new Response(JSON.stringify({ state: true, cid }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (url.includes("webapi.115.com/files")) {
              const cid = new URL(url).searchParams.get("cid") ?? "0";
              return new Response(
                JSON.stringify({ state: true, data: (h1Folders[cid] ?? []).map((f) => ({ cid: f.cid, n: f.name })) }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            if (url.includes("webapi.115.com/share/receive")) {
              return new Response(JSON.stringify({ state: true }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return new Response("{}", { status: 404 });
          }
        });
        const [h1CT, h1ST] = InMemoryTransport.createLinkedPair();
        const h1Client = new Client({ name: "h1-client", version: "1.2.0" });
        await Promise.all([h1Srv.connect(h1ST), h1Client.connect(h1CT)]);
        try {
          await h1Client.callTool({ name: "search_media_resources", arguments: { query: "Re:从零开始的异世界生活 动漫 第一季" } });
          const h1Res = await h1Client.callTool({
            name: "save_115_season_pack",
            arguments: {
              folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
              packId: "season-01"
            }
          });
          expect(h1Res.isError).toBe(false);
          // '影视' MUST be created at cid=0 (NOT hijacked into existing cid=777 'Re:ゼロから始める異世界生活'!)
          expect(h1Created[0]).toBe("0:影视");
          expect(h1Created[1]).toBe("800:Re：从零开始的异世界生活");
          expect(h1Created[2]).toBe("801:Season 01");
        } finally {
          await h1Mgr.closeActiveSession();
          await h1Client.close();
          await h1Srv.close();
          rmSync(h1DataDir, { recursive: true, force: true });
        }
      } finally {
        await pan115AuthManager.closeActiveSession();
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("REQ-22: supports Agent-supplied searchKeywords + explicit seasonPlans routing S1, subtitle-only S3, and /Specials with security guards", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dataDir = mkdtempSync(join(tmpdir(), "starfire-req22-"));
    try {
      const store = new MemorySecretStore({
        PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
      });
      const foldersByParent = new Map<string, Array<{ cid: string; name: string }>>([
        ["0", [{ cid: "777", name: "Re:ゼロから始める異世界生活" }]]
      ]);
      const cidToPath = new Map<string, string>([
        ["0", "/"],
        ["777", "/Re:ゼロから始める異世界生活"]
      ]);
      let nextCid = 2001;
      const receivedByShare = new Map<string, string>();
      const createdAtParent: string[] = [];

      const { server, pan115AuthManager } = createMediaFinderServer({
        secretStore: store,
        config: {
          ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
          dataDir,
          pan115DefaultCid: "0",
          pan115RootConfigured: true,
          pan115DefaultFolderLabel: "/"
        },
        providers: [
          {
            name: "mock-req22",
            async search(kws) {
              const kw = kws[0] ?? "";
              if (kw.includes("第一季")) {
                return [
                  {
                    provider: "mock-req22",
                    title: "Re：从零开始的异世界生活 第一季 1080p",
                    url: "https://115.com/s/sw22s1?password=aaaa",
                    extractCode: "aaaa",
                    sourceType: "pan115"
                  }
                ];
              }
              if (kw.includes("第三季") || kw.includes("袭击篇")) {
                return [
                  {
                    provider: "mock-req22",
                    title: "Re：从零开始的异世界生活 袭击篇 1080p",
                    url: "https://115.com/s/sw22s3?password=cccc",
                    extractCode: "cccc",
                    sourceType: "pan115"
                  }
                ];
              }
              if (kw.includes("OVA") || kw.includes("冰结之绊")) {
                return [
                  {
                    provider: "mock-req22",
                    title: "Re：从零开始的异世界生活 冰结之绊 OVA",
                    url: "https://115.com/s/sw22ova?password=oooo",
                    extractCode: "oooo",
                    sourceType: "pan115"
                  }
                ];
              }
              return [];
            }
          }
        ],
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("api.bgm.tv")) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 140001,
                    type: 2,
                    name: "Re:ゼロから始める異世界生活",
                    name_cn: "Re：从零开始的异世界生活",
                    date: "2016-04-04",
                    eps: 25
                  }
                ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          if (url.includes("webapi.115.com/share/snap")) {
            const code = new URL(url).searchParams.get("share_code") ?? "";
            const titleMap: Record<string, string> = {
              sw22s1: "ReZero 第一季",
              sw22s3: "ReZero 袭击篇 反击篇",
              sw22ova: "冰结之绊 OVA"
            };
            return new Response(
              JSON.stringify({
                state: true,
                data: {
                  shareinfo: { share_title: titleMap[code] ?? code },
                  count: 1,
                  list: [{ cid: `fid_${code}`, n: titleMap[code] ?? code, s: 1024 }]
                }
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          if (url.includes("webapi.115.com/files/add")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const pid = params.get("pid") ?? "0";
            const cname = params.get("cname") ?? "";
            createdAtParent.push(`${pid}:${cname}`);
            const newCid = String(nextCid++);
            const list = foldersByParent.get(pid) ?? [];
            list.push({ cid: newCid, name: cname });
            foldersByParent.set(pid, list);
            foldersByParent.set(newCid, []);
            cidToPath.set(newCid, `${cidToPath.get(pid) === "/" ? "" : cidToPath.get(pid) ?? ""}/${cname}`);
            return new Response(JSON.stringify({ state: true, cid: newCid }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          if (url.includes("webapi.115.com/files")) {
            const cid = new URL(url).searchParams.get("cid") ?? "0";
            const children = (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name }));
            return new Response(JSON.stringify({ state: true, data: children }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          if (url.includes("webapi.115.com/share/receive")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            receivedByShare.set(params.get("share_code") ?? "", params.get("cid") ?? "");
            return new Response(JSON.stringify({ state: true }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response("{}", { status: 404 });
        }
      });

      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "starfire-req22-client", version: "1.2.0" });
      await Promise.all([server.connect(sT), client.connect(cT)]);

      try {
        // 1. Agent supplies structured canonicalTitle + searchKeywords
        const searchRes = await client.callTool({
          name: "search_media_resources",
          arguments: {
            query: "Re:从零开始的异世界生活 第一季到第四季 含OVA",
            canonicalTitle: "Re：从零开始的异世界生活",
            aliases: ["ReZero"],
            seasonFrom: 1,
            seasonTo: 4,
            searchKeywords: ["ReZero 第一季", "ReZero 袭击篇", "ReZero 冰结之绊 OVA"]
          }
        });
        const sc = searchRes.structuredContent as {
          searchedKeywords: string[];
          candidates: Array<{ index: number; url: string; seasonConfidence?: string }>;
        };
        expect(sc.searchedKeywords).toEqual(["ReZero 第一季", "ReZero 袭击篇", "ReZero 冰结之绊 OVA"]);
        const idxS1 = sc.candidates.find((c) => c.url.includes("sw22s1"))!.index;
        const idxS3 = sc.candidates.find((c) => c.url.includes("sw22s3"))!.index;
        const idxOva = sc.candidates.find((c) => c.url.includes("sw22ova"))!.index;

        // 2. Security validation rejections on seasonPlans
        const badSeasonKind = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              { seasonNumber: 1, folderKind: "specials", folderPath: "/ReZero/Specials", candidateIndices: [idxOva] }
            ]
          }
        });
        expect(badSeasonKind.isError).toBe(true);

        const badPath = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              { seasonNumber: 0, folderKind: "specials", folderPath: "/../..", candidateIndices: [idxOva] }
            ]
          }
        });
        expect(badPath.isError).toBe(true);

        const badRisk = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 0,
                folderKind: "specials",
                folderPath: "/ReZero/Specials",
                items: [{ url: "https://115.com/s/swbad", label: "virus_installer.exe" }]
              }
            ]
          }
        });
        expect(badRisk.isError).toBe(true);

        const badChannel = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/ReZero/Season 01",
                items: [{ url: "https://pan.baidu.com/s/1abc", label: "S1" }]
              }
            ]
          }
        });
        expect(badChannel.isError).toBe(true);

        // 3. Explicit 3-segment seasonPlans routing S1, subtitle-only S3, and /影视/Re：从零开始的异世界生活/Specials
        const saveRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                candidateIndices: [idxS1]
              },
              {
                seasonNumber: 3,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 03",
                candidateIndices: [idxS3]
              },
              {
                seasonNumber: 0,
                folderKind: "specials",
                folderPath: "/影视/Re：从零开始的异世界生活/Specials",
                candidateIndices: [idxOva]
              }
            ]
          }
        });
        expect(saveRes.isError).toBe(false);
        const saveSc = saveRes.structuredContent as {
          succeededCount: number;
          seasonResults: Array<{ seasonNumber: number; folderKind: string; targetCid: string; folderPath: string }>;
        };
        expect(saveSc.succeededCount).toBe(3);

        // '影视' MUST be created at cid=0 (NOT hijacked by existing cid=777 series alias!)
        expect(createdAtParent[0]).toBe("0:影视");
        const cidS1 = receivedByShare.get("sw22s1")!;
        const cidS3 = receivedByShare.get("sw22s3")!;
        const cidOva = receivedByShare.get("sw22ova")!;
        expect(new Set([cidS1, cidS3, cidOva]).size).toBe(3);
        expect(cidToPath.get(cidS1)).toBe("/影视/Re：从零开始的异世界生活/Season 01");
        expect(cidToPath.get(cidS3)).toBe("/影视/Re：从零开始的异世界生活/Season 03");
        expect(cidToPath.get(cidOva)).toBe("/影视/Re：从零开始的异世界生活/Specials");

        // 4. Reject cross-kind existingTargetCid conflict (passing Specials CID for Season 01)
        const crossKindConflict = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                existingTargetCid: cidOva,
                candidateIndices: [idxS1]
              }
            ]
          }
        });
        expect(crossKindConflict.isError).toBe(true);
        expect((crossKindConflict.content as Array<{ text: string }>)[0]?.text ?? "").toContain("不匹配");

        // 5. Follow-up search surfaces all 3 rememberedFolders (incl. specials)
        const followUp = await client.callTool({
          name: "search_media_resources",
          arguments: {
            query: "ReZero",
            canonicalTitle: "Re：从零开始的异世界生活",
            searchKeywords: ["ReZero 第一季"]
          }
        });
        const fuSc = followUp.structuredContent as {
          rememberedFolders: Array<{ seasonNumber: number; folderKind: string; targetCid: string }>;
        };
        expect(fuSc.rememberedFolders.map((f) => `${f.seasonNumber}:${f.folderKind}:${f.targetCid}`)).toEqual([
          `1:season:${cidS1}`,
          `3:season:${cidS3}`,
          `0:specials:${cidOva}`
        ]);

        // 6. Cycle 13 regressions: contradictory (seasonNumber, folderKind), combined candidateIndices+items dedup & >20 cap, cross-series CID hijack
        const badZeroSeason = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [{ seasonNumber: 0, folderKind: "season", folderPath: "/ReZero/Season 01", candidateIndices: [idxS1] }]
          }
        });
        expect(badZeroSeason.isError).toBe(true);

        const badOneBundle = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [{ seasonNumber: 1, folderKind: "bundle", folderPath: "/ReZero/Season 01", candidateIndices: [idxS1] }]
          }
        });
        expect(badOneBundle.isError).toBe(true);

        // Deduplicate identical URL when passed via both candidateIndices and items
        const dedupPlanRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                candidateIndices: [idxS1],
                items: [{ url: "https://115cdn.com/s/sw22s1?password=aaaa", extractCode: "aaaa", label: "dup" }]
              }
            ]
          }
        });
        expect(dedupPlanRes.isError).toBe(false);
        expect((dedupPlanRes.structuredContent as { succeededCount: number }).succeededCount).toBe(1);

        // Reject combined >20 unique URLs
        const tooManyItems = Array.from({ length: 20 }, (_, i) => ({
          url: `https://115.com/s/swtoomany${String(i + 1).padStart(2, "0")}`,
          label: `ep ${i + 1}`
        }));
        const capRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                candidateIndices: [idxS1],
                items: tooManyItems
              }
            ]
          }
        });
        expect(capRes.isError).toBe(true);
        expect((capRes.content as Array<{ text: string }>)[0]?.text ?? "").toContain("上限 20");

        // Cross-series CID hijack guard: Series B cannot reuse Series A's Season 01 CID
        const { SeriesFolderStore } = await import("../src/storage/series-folders.js");
        new SeriesFolderStore(dataDir).remember({
          externalId: "tmdb:tv:999999",
          seriesTitle: "完全不同的剧",
          aliases: ["OtherSeries"],
          seasonNumber: 1,
          folderKind: "season",
          baseCid: "0",
          targetCid: "8888",
          folderPath: "/完全不同的剧/Season 01",
          relativeFolderPath: "/完全不同的剧/Season 01",
          transferredEpisodes: [1]
        });
        const crossSeriesRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                existingTargetCid: "8888",
                candidateIndices: [idxS1]
              }
            ]
          }
        });
        expect(crossSeriesRes.isError).toBe(true);
        expect((crossSeriesRes.content as Array<{ text: string }>)[0]?.text ?? "").toContain("跨剧/跨季");

        // Mid-batch auth failure in seasonPlans reports Specials label cleanly in pendingSeasons
        let expireOnOva = false;
        const { server: mid22Srv, pan115AuthManager: mid22Mgr } = createMediaFinderServer({
          secretStore: store,
          openBrowserImpl: async () => false,
          config: {
            ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
            dataDir,
            pan115DefaultCid: "0",
            pan115RootConfigured: true,
            pan115DefaultFolderLabel: "/"
          },
          fetchImpl: async (url: string) => {
            if (url.includes("qrcodeapi.115.com/api/1.0/")) {
              return new Response(JSON.stringify({ state: 1, data: { uid: "m22", time: 1, sign: "s", qrcode: "https://115.com/scan/m22" } }), { status: 200 });
            }
            if (url.includes("qrcodeapi.115.com/get/status/")) {
              return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
            }
            if (url.includes("webapi.115.com/share/snap")) {
              const code = new URL(url).searchParams.get("share_code") ?? "";
              if (code === "sw22ova" && expireOnOva) {
                return new Response(JSON.stringify({ state: false, errno: 99, error: "expired" }), { status: 200 });
              }
              return new Response(
                JSON.stringify({ state: true, data: { shareinfo: { share_title: code }, count: 1, list: [{ cid: `f_${code}`, n: code, s: 100 }] } }),
                { status: 200 }
              );
            }
            if (url.includes("webapi.115.com/files")) {
              const cid = new URL(url).searchParams.get("cid") ?? "0";
              return new Response(JSON.stringify({ state: true, data: (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name })) }), { status: 200 });
            }
            if (url.includes("webapi.115.com/share/receive")) {
              expireOnOva = true;
              return new Response(JSON.stringify({ state: true }), { status: 200 });
            }
            return new Response("{}", { status: 404 });
          }
        });
        const [m22CT, m22ST] = InMemoryTransport.createLinkedPair();
        const m22Client = new Client({ name: "mid-22", version: "1.2.0" });
        await Promise.all([mid22Srv.connect(m22ST), m22Client.connect(m22CT)]);
        try {
          const mid22Res = await m22Client.callTool({
            name: "save_115_season_pack",
            arguments: {
              seasonPlans: [
                {
                  seasonNumber: 1,
                  folderKind: "season",
                  folderPath: "/影视/Re：从零开始的异世界生活/Season 01",
                  items: [{ url: "https://115.com/s/sw22s1?password=aaaa", extractCode: "aaaa", label: "S1" }]
                },
                {
                  seasonNumber: 0,
                  folderKind: "specials",
                  folderPath: "/影视/Re：从零开始的异世界生活/Specials",
                  items: [{ url: "https://115.com/s/sw22ova?password=oooo", extractCode: "oooo", label: "OVA" }]
                }
              ]
            }
          });
          expect(mid22Res.isError).toBe(true);
          const m22Sc = mid22Res.structuredContent as {
            completedSeasons: Array<{ seasonNumber: number; folderKind: string; seasonLabel: string }>;
            pendingSeasons: Array<{ seasonNumber: number; folderKind: string; seasonLabel: string }>;
          };
          expect(m22Sc.completedSeasons[0]?.seasonLabel).toBe("第 1 季");
          expect(m22Sc.pendingSeasons[0]?.folderKind).toBe("specials");
          expect(m22Sc.pendingSeasons[0]?.seasonLabel).toBe("Specials (OVA/SP)");
        } finally {
          await mid22Mgr.closeActiveSession();
          await m22Client.close();
          await mid22Srv.close();
        }
      } finally {
        await pan115AuthManager.closeActiveSession();
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("Issue #3: multi-series seasonPlans isolates seriesFolderStore per job, blocks mismatched CID hijack, and returns actual reused folderPath", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dataDir = mkdtempSync(join(tmpdir(), "starfire-issue3-"));
    const foldersByParent = new Map<string, Array<{ cid: string; name: string }>>([
      ["900", []]
    ]);
    let nextCid = 5000;
    const offlineTasks: Array<{ wp_path_id: string; url: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.themoviedb.org/3/search/tv")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 203744,
                name: "谜探休格",
                original_name: "Sugar",
                first_air_date: "2024-04-05",
                overview: "Private detective John Sugar."
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.includes("api.themoviedb.org/3/tv/203744")) {
        return new Response(
          JSON.stringify({
            id: 203744,
            name: "谜探休格",
            original_name: "Sugar",
            first_air_date: "2024-04-05",
            alternative_titles: { results: [{ title: "Sugar" }] }
          }),
          { status: 200 }
        );
      }
      if (url.includes("webapi.115.com/files/add")) {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(bodyText);
        const pid = params.get("pid") ?? "0";
        const cname = params.get("cname") ?? "";
        const list = foldersByParent.get(pid) ?? [];
        const existing = list.find((f) => f.name === cname);
        if (existing) {
          return new Response(JSON.stringify({ state: true, cid: existing.cid, file_id: existing.cid }), {
            status: 200
          });
        }
        const cid = String(nextCid++);
        list.push({ cid, name: cname });
        foldersByParent.set(pid, list);
        foldersByParent.set(cid, []);
        return new Response(JSON.stringify({ state: true, cid, file_id: cid }), { status: 200 });
      }
      if (url.includes("webapi.115.com/files")) {
        const parsed = new URL(url);
        const cid = parsed.searchParams.get("cid") ?? "0";
        if (parsed.searchParams.get("aid") === "1" && !parsed.searchParams.has("limit")) {
          return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            state: true,
            data: (foldersByParent.get(cid) ?? []).map((f) => ({ cid: f.cid, n: f.name }))
          }),
          { status: 200 }
        );
      }
      if (url.includes("ct=offline&ac=space")) {
        return new Response(JSON.stringify({ state: true, sign: "sig", time: 1798277000 }), { status: 200 });
      }
      if (url.includes("115.com/web/lixian/")) {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(bodyText);
        if (url.includes("add_task_url") || url.includes("add_task_urls")) {
          offlineTasks.push({
            wp_path_id: params.get("wp_path_id") ?? "",
            url: params.get("url") ?? params.get("url[0]") ?? ""
          });
          return new Response(
            JSON.stringify({
              state: true,
              result: [{ state: true, info_hash: "deadbeef00000000000000000000000000000001" }]
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ state: true, sign: "sig", time: 1798277000 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    try {
      const store = new MemorySecretStore({
        TMDB_API_KEY: "test-tmdb-key",
        PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
      });
      const { server, pan115AuthManager, seriesFolderStore } = createMediaFinderServer({
        secretStore: store,
        config: {
          ...loadConfig({ STARFIRE_PANSOU_MODE: "demo" }),
          dataDir,
          pansouBaseUrl: undefined,
          customSearchProviders: [],
          bangumiUserAgent: "starfire-dev/starfire-media-finder/1.3.0 (https://example.com)",
          enableNicheProvider: false,
          pan115DefaultCid: "900",
          pan115RootConfigured: true,
          pan115DefaultFolderLabel: "/追剧",
          pan115DefaultRemoteAccess: "local",
          baiduDefaultTargetPath: "/StarfireDownloads",
          metadataCacheTtlMs: 60000,
          httpTimeoutMs: 5000,
          pansouTimeoutMs: 5000,
          keychainServiceName: "starfire-test-issue3"
        },
        fetchImpl: mockFetch
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "issue3-test-client", version: "1.0.0" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        // 1. Search Sugar (tmdb:tv:203744) so lastSearchResult is set to 谜探休格
        await client.callTool({
          name: "search_media_resources",
          arguments: { query: "谜探休格 S01" }
        });

        // 2. Save explicit multi-series seasonPlans spanning 3 distinct shows
        const multiRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/狂怒追缉/Season 01",
                items: [{ url: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111", label: "狂怒追缉 S01" }]
              },
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/寡妇湾/Season 01",
                items: [{ url: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222", label: "寡妇湾 S01" }]
              },
              {
                seasonNumber: 2,
                folderKind: "season",
                folderPath: "/谜探休格/Season 02",
                items: [{ url: "magnet:?xt=urn:btih:3333333333333333333333333333333333333333", label: "谜探休格 S02" }]
              }
            ]
          }
        });
        expect(multiRes.isError).toBe(false);
        const multiSc = multiRes.structuredContent as {
          seasonResults: Array<{ folderPath: string; targetCid: string }>;
        };
        const rageCid = multiSc.seasonResults[0]!.targetCid;
        const widowCid = multiSc.seasonResults[1]!.targetCid;
        const sugarS2Cid = multiSc.seasonResults[2]!.targetCid;

        // Verify Sugar's memory ONLY contains S02, never 狂怒追缉 or 寡妇湾
        const sugarEntries = seriesFolderStore.listAllForSeries({
          externalId: "tmdb:tv:203744",
          seriesTitle: "谜探休格",
          aliases: ["Sugar"]
        });
        expect(sugarEntries).toHaveLength(1);
        expect(sugarEntries[0]?.seasonNumber).toBe(2);
        expect(sugarEntries[0]?.targetCid).toBe(sugarS2Cid);
        expect(sugarEntries[0]?.folderPath).toBe("/追剧/谜探休格/Season 02");

        // Verify other shows were stored cleanly without Sugar's externalId
        const widowEntry = seriesFolderStore.findByTargetCid(widowCid);
        expect(widowEntry?.seriesTitle).toBe("寡妇湾");
        expect(widowEntry?.externalId).toBeUndefined();
        const rageEntry = seriesFolderStore.findByTargetCid(rageCid);
        expect(rageEntry?.seriesTitle).toBe("狂怒追缉");
        expect(rageEntry?.externalId).toBeUndefined();

        // 3. Even if a legacy corrupted entry links tmdb:tv:203744 S01 to 寡妇湾's CID,
        // saving /谜探休格/Season 01 MUST NOT hijack to 寡妇湾's CID!
        seriesFolderStore.remember({
          externalId: "tmdb:tv:203744",
          seriesTitle: "谜探休格",
          aliases: ["Sugar"],
          seasonNumber: 1,
          folderKind: "season",
          baseCid: "900",
          targetCid: widowCid,
          folderPath: "/追剧/寡妇湾/Season 01",
          relativeFolderPath: "/寡妇湾/Season 01",
          transferredEpisodes: []
        });

        const sugarS1Res = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/谜探休格/Season 01",
                items: [{ url: "magnet:?xt=urn:btih:4444444444444444444444444444444444444444", label: "谜探休格 S01" }]
              }
            ]
          }
        });
        expect(sugarS1Res.isError).toBe(false);
        const s1Sc = sugarS1Res.structuredContent as {
          ok: boolean;
          targetCid: string;
          folderPath: string;
          reusedExistingCid?: boolean;
        };
        expect(s1Sc.ok).toBe(true);
        expect(s1Sc.targetCid).not.toBe(widowCid);
        expect(s1Sc.reusedExistingCid).toBe(false);
        expect(offlineTasks[offlineTasks.length - 1]?.wp_path_id).toBe(s1Sc.targetCid);

        // 4. Legitimate alias reuse (/Sugar/Season 01 matches /追剧/谜探休格/Season 01)
        // reuses Sugar's real S01 CID and returns the actual resolved folderPath
        const aliasReuseRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/Sugar/Season 01",
                items: [{ url: "magnet:?xt=urn:btih:5555555555555555555555555555555555555555", label: "Sugar S01E02" }]
              }
            ]
          }
        });
        expect(aliasReuseRes.isError).toBe(false);
        const aliasSc = aliasReuseRes.structuredContent as {
          ok: boolean;
          targetCid: string;
          folderPath: string;
          reusedExistingCid?: boolean;
        };
        expect(aliasSc.ok).toBe(true);
        expect(aliasSc.reusedExistingCid).toBe(true);
        expect(aliasSc.targetCid).toBe(s1Sc.targetCid);
        expect(aliasSc.folderPath).toBe("/追剧/谜探休格/Season 01");

        // 5. HIGH #1: explicit existingTargetCid pointing to Sugar S02 MUST be rejected for /寡妇湾/Season 02
        const crossShowCidRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 2,
                folderKind: "season",
                folderPath: "/寡妇湾/Season 02",
                existingTargetCid: sugarS2Cid,
                items: [{ url: "magnet:?xt=urn:btih:6666666666666666666666666666666666666666", label: "寡妇湾 S02" }]
              }
            ]
          }
        });
        expect(crossShowCidRes.isError).toBe(true);

        // HIGH #1 (inverse): explicit existingTargetCid for Show B (widowCid) MUST be allowed
        // even when lastSearchResult is Show A (Sugar)
        const widowReuseRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/寡妇湾/Season 01",
                existingTargetCid: widowCid,
                items: [{ url: "magnet:?xt=urn:btih:7777777777777777777777777777777777777777", label: "寡妇湾 S01E02" }]
              }
            ]
          }
        });
        expect(widowReuseRes.isError).toBe(false);
        const widowReuseSc = widowReuseRes.structuredContent as { targetCid: string; reusedExistingCid?: boolean };
        expect(widowReuseSc.targetCid).toBe(widowCid);
        expect(widowReuseSc.reusedExistingCid).toBe(true);

        // 6. MEDIUM #2: explicit override CID different from matchedRemembered.targetCid
        // must NOT attach matchedRemembered's path to the explicit CID
        const customOverrideCid = "888888";
        foldersByParent.set(customOverrideCid, []);
        const overrideRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/Sugar/Season 01",
                existingTargetCid: customOverrideCid,
                items: [{ url: "magnet:?xt=urn:btih:8888888888888888888888888888888888888888", label: "Sugar S01E03" }]
              }
            ]
          }
        });
        expect(overrideRes.isError).toBe(false);
        const overrideSc = overrideRes.structuredContent as { targetCid: string; folderPath: string };
        expect(overrideSc.targetCid).toBe(customOverrideCid);
        expect(overrideSc.folderPath).toBe("/Sugar/Season 01");

        // 7. MEDIUM #4: generic bundle leaf (/狂怒追缉/全集 vs /寡妇湾/全集) must NOT collide
        const bundleRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 0,
                folderKind: "bundle",
                folderPath: "/狂怒追缉/全集",
                items: [{ url: "magnet:?xt=urn:btih:9999999999999999999999999999999999999991", label: "狂怒追缉 全集" }]
              },
              {
                seasonNumber: 0,
                folderKind: "bundle",
                folderPath: "/寡妇湾/全集",
                items: [{ url: "magnet:?xt=urn:btih:9999999999999999999999999999999999999992", label: "寡妇湾 全集" }]
              }
            ]
          }
        });
        expect(bundleRes.isError).toBe(false);
        const bundleSc = bundleRes.structuredContent as {
          seasonResults: Array<{ targetCid: string; folderPath: string; relativeFolderPath: string }>;
        };
        expect(bundleSc.seasonResults[0]?.targetCid).not.toBe(bundleSc.seasonResults[1]?.targetCid);
        // LOW #6: relativeFolderPath must NOT carry root prefix /追剧
        expect(bundleSc.seasonResults[0]?.relativeFolderPath).toBe("/狂怒追缉/全集");
        expect(bundleSc.seasonResults[0]?.folderPath).toBe("/追剧/狂怒追缉/全集");

        // 8. LOW #5: conflicting year suffixes (2008 vs 2024) must NOT match Sugar (2024)
        const remakeRes = await client.callTool({
          name: "save_115_season_pack",
          arguments: {
            seasonPlans: [
              {
                seasonNumber: 1,
                folderKind: "season",
                folderPath: "/谜探休格 (2008)/Season 01",
                items: [{ url: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", label: "谜探休格 2008 S01" }]
              }
            ]
          }
        });
        expect(remakeRes.isError).toBe(false);
        const remakeSc = remakeRes.structuredContent as { targetCid: string; reusedExistingCid?: boolean };
        expect(remakeSc.reusedExistingCid).toBe(false);
        expect(remakeSc.targetCid).not.toBe(s1Sc.targetCid);
        expect(remakeSc.targetCid).not.toBe(customOverrideCid);
        const remakeEntry = seriesFolderStore.findByTargetCid(remakeSc.targetCid);
        expect(remakeEntry?.externalId).toBeUndefined();
      } finally {
        await pan115AuthManager.closeActiveSession();
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
