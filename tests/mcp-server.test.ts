import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMediaFinderServer } from "../src/server.js";
import { MemorySecretStore } from "../src/security/keychain.js";
import { MCP_APP_MIME_TYPE, RESULTS_CARD_RESOURCE_URI } from "../src/ui/card-html.js";

describe("REQ-05, REQ-06, REQ-07: MCP Server protocol, MCP App resource & response redaction", () => {
  it("lists all 9 tools and 1 MCP App UI resource, executes search, checks 115 QR/share tools, and renders HTML card", async () => {
    const secretStore = new MemorySecretStore({
      TMDB_API_KEY: "top-secret-tmdb-key-do-not-leak"
    });

    const { server, pan115AuthManager } = createMediaFinderServer({
      secretStore,
      openBrowserImpl: async () => false,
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
        "list_115_offline_tasks",
        "resolve_media_metadata",
        "save_115_share_link",
        "search_media_resources",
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
      expect(shareText).toContain("start_115_qr_login");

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
});
