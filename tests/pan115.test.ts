import { describe, expect, it, vi } from "vitest";
import { PAN115_AUTH_EXPIRED_CODE, Pan115OfflineAdapter } from "../src/adapters/pan115.js";
import { MemorySecretStore } from "../src/security/keychain.js";

describe("REQ-03: 115 Official Open API Offline Download Adapter", () => {
  it("submits magnet URI to /open/offline/add_task_urls with target cid and Bearer auth", async () => {
    const store = new MemorySecretStore({
      PAN115_ACCESS_TOKEN: "115-live-access-token"
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://proapi.115.com/open/offline/add_task_urls");
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer 115-live-access-token");
      const body = String(init?.body ?? "");
      expect(body).toContain("wp_path_id=29881122");
      expect(body).toContain("magnet%3A%3Fxt%3Durn%3Abtih%3A12345");

      return new Response(
        JSON.stringify({
          state: true,
          code: 0,
          data: [{ state: true, info_hash: "12345", task_id: "task-115-001" }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const adapter = new Pan115OfflineAdapter({
      secretStore: store,
      defaultCid: "0",
      fetchImpl: fetchMock
    });

    const res = await adapter.addOfflineTasks({
      urls: ["magnet:?xt=urn:btih:12345"],
      targetCid: "29881122",
      confirmedManualReview: true
    });

    expect(res.ok).toBe(true);
    expect(res.targetCid).toBe("29881122");
    expect(res.submittedCount).toBe(1);
    expect(res.taskIds).toEqual(["task-115-001"]);
    expect(res.tokenPolicyNotice).toContain("2 active Refresh Tokens");
  });

  it("handles 40140116 token expiry with actionable reauth and device_manage guidance", async () => {
    const store = new MemorySecretStore({
      PAN115_ACCESS_TOKEN: "expired-access-token"
    });

    const adapter = new Pan115OfflineAdapter({
      secretStore: store,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            state: false,
            code: 40140116,
            message: "access_token has expired or been revoked"
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    });

    const res = await adapter.addOfflineTasks({
      urls: ["magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12"]
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(PAN115_AUTH_EXPIRED_CODE);
    expect(res.reauthGuidance).toContain("https://115.com/?mode=device_manage");
    expect(res.reauthGuidance).toContain("2 个 Refresh Token");
  });

  it("rejects unsupported URI schemes and missing credentials safely", async () => {
    const emptyStore = new MemorySecretStore();
    const adapter = new Pan115OfflineAdapter({
      secretStore: emptyStore,
      fetchImpl: async () => {
        throw new Error("fetch should not be called");
      }
    });

    const badUri = await adapter.addOfflineTasks({ urls: ["javascript:alert(1)"] });
    expect(badUri.ok).toBe(false);
    expect(badUri.errorCode).toBe("UNSUPPORTED_URI");

    const shareUrl = await adapter.addOfflineTasks({ urls: ["https://115cdn.com/s/sww09p036i1?password=GWEB"] });
    expect(shareUrl.ok).toBe(false);
    expect(shareUrl.errorCode).toBe("SHARE_LINK_NOT_OFFLINE");

    const missingCreds = await adapter.addOfflineTasks({ urls: ["magnet:?xt=urn:btih:11111"] });
    expect(missingCreds.ok).toBe(false);
    expect(missingCreds.errorCode).toBe("MISSING_CREDENTIALS");
    expect(missingCreds.reauthGuidance).toContain("start_115_qr_login");
  });

  it("accepts uppercase MAGNET:? URI schemes and detects per-item task rejection in payload.data", async () => {
    const store = new MemorySecretStore({ PAN115_ACCESS_TOKEN: "valid-token" });
    const adapter = new Pan115OfflineAdapter({
      secretStore: store,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            state: true,
            code: 0,
            data: [{ state: false, code: 10008, message: "task already exists or invalid hash" }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    });

    const res = await adapter.addOfflineTasks({
      urls: ["MAGNET:?xt=urn:btih:ABCDEF123456"]
    });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("10008");
    expect(res.message).toContain("task already exists");
  });

  it("REQ-11: saves 115 share links via /share/snap and /share/receive using PAN115_COOKIE", async () => {
    const store = new MemorySecretStore({
      PAN115_COOKIE: "UID=123456_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      const headers = init?.headers as Record<string, string>;
      expect(headers.Cookie).toContain("SEID=seidsecret1234567890");

      if (url.includes("webapi.115.com/share/snap")) {
        expect(url).toContain("share_code=sww09p036i1");
        expect(url).toContain("receive_code=GWEB");
        return new Response(
          JSON.stringify({
            state: true,
            data: {
              shareinfo: { share_title: "沙丘2 2024 4K" },
              list: [
                { cid: "9988776655", n: "沙丘2 2024 4K 目录" },
                { fid: "5544332211", n: "Dune.Part.Two.2024.2160p.mkv" }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("webapi.115.com/share/receive")) {
        expect(init?.method).toBe("POST");
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("share_code")).toBe("sww09p036i1");
        expect(body.get("receive_code")).toBe("GWEB");
        expect(body.get("file_id")).toBe("9988776655,5544332211");
        expect(body.get("cid")).toBe("29881122");
        return new Response(JSON.stringify({ state: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }

      return new Response("{}", { status: 404 });
    });

    const adapter = new Pan115OfflineAdapter({ secretStore: store, fetchImpl: fetchMock });
    const res = await adapter.saveShareLink({
      shareUrl: "https://115cdn.com/s/sww09p036i1?password=GWEB",
      targetCid: "29881122"
    });

    expect(res.ok).toBe(true);
    expect(res.shareCode).toBe("sww09p036i1");
    expect(res.receivedCount).toBe(2);
    expect(res.shareTitle).toBe("沙丘2 2024 4K");
    expect(calls.length).toBe(2);
  });

  it("REQ-11: falls back to Web Cookie offline download and task listing when PAN115_COOKIE is stored", async () => {
    const store = new MemorySecretStore({
      PAN115_COOKIE: "UID=888777_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("ct=offline&ac=space")) {
        return new Response(JSON.stringify({ state: true, sign: "space-sign-99", time: 1798277000 }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url.includes("ct=lixian&ac=add_task_urls")) {
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("uid")).toBe("888777");
        expect(body.get("sign")).toBe("space-sign-99");
        expect(body.get("url[0]")).toBe("magnet:?xt=urn:btih:abcdef1234567890");
        return new Response(
          JSON.stringify({
            state: true,
            result: [{ state: true, info_hash: "abcdef1234567890" }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("ct=lixian&ac=task_lists")) {
        return new Response(
          JSON.stringify({
            state: true,
            count: 1,
            tasks: [
              {
                info_hash: "abcdef1234567890",
                name: "Dune.Part.Two.2024.2160p.mkv",
                size: 1234567890,
                status: 2,
                percentDone: 100
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const adapter = new Pan115OfflineAdapter({ secretStore: store, fetchImpl: fetchMock });

    const offlineRes = await adapter.addOfflineTasks({
      urls: ["magnet:?xt=urn:btih:abcdef1234567890"],
      targetCid: "0"
    });
    expect(offlineRes.ok).toBe(true);
    expect(offlineRes.authMode).toBe("cookie");
    expect(offlineRes.taskIds).toEqual(["abcdef1234567890"]);

    const listRes = await adapter.listOfflineTasks(1);
    expect(listRes.ok).toBe(true);
    expect(listRes.authMode).toBe("cookie");
    expect(listRes.tasks[0]?.statusLabel).toBe("已完成");
    expect(listRes.tasks[0]?.percentDone).toBe(100);
  });

  it("REQ-11: auto-refreshes expired Open API access token via PAN115_REFRESH_TOKEN and retries once", async () => {
    const store = new MemorySecretStore({
      PAN115_ACCESS_TOKEN: "stale-access-token",
      PAN115_REFRESH_TOKEN: "valid-refresh-token"
    });

    let addCalls = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("passportapi.115.com/open/refreshToken")) {
        return new Response(
          JSON.stringify({
            state: 1,
            data: {
              access_token: "fresh-access-token-002",
              refresh_token: "fresh-refresh-token-002"
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("proapi.115.com/open/offline/add_task_urls")) {
        addCalls += 1;
        const headers = init?.headers as Record<string, string>;
        if (addCalls === 1) {
          expect(headers.Authorization).toBe("Bearer stale-access-token");
          return new Response(JSON.stringify({ state: false, code: 40140116, message: "expired" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        expect(headers.Authorization).toBe("Bearer fresh-access-token-002");
        return new Response(
          JSON.stringify({ state: true, data: [{ state: true, task_id: "refreshed-task-1" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const adapter = new Pan115OfflineAdapter({ secretStore: store, fetchImpl: fetchMock });
    const res = await adapter.addOfflineTasks({ urls: ["magnet:?xt=urn:btih:123456"] });

    expect(res.ok).toBe(true);
    expect(res.taskIds).toEqual(["refreshed-task-1"]);
    expect(await store.getSecret("PAN115_ACCESS_TOKEN")).toBe("fresh-access-token-002");
    expect(await store.getSecret("PAN115_REFRESH_TOKEN")).toBe("fresh-refresh-token-002");
  });

  it("REQ-11: rejects non-JSON HTML HTTP 200 responses across all 115 methods (no false-positive ok:true)", async () => {
    const html200 = () =>
      new Response("<!doctype html><html><body>Please login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });

    const openApiStore = new MemorySecretStore({ PAN115_ACCESS_TOKEN: "tok-1" });
    const openApiAdapter = new Pan115OfflineAdapter({
      secretStore: openApiStore,
      fetchImpl: async () => html200()
    });
    const openAdd = await openApiAdapter.addOfflineTasks({ urls: ["magnet:?xt=urn:btih:abc"] });
    expect(openAdd.ok).toBe(false);
    expect(openAdd.errorCode).toBe("INVALID_RESPONSE");

    const openList = await openApiAdapter.listOfflineTasks(1);
    expect(openList.ok).toBe(false);
    expect(openList.errorCode).toBe("INVALID_RESPONSE");

    const cookieStore = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });
    const cookieAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("ct=offline&ac=space")) {
          return new Response(JSON.stringify({ state: true, sign: "s1", time: 1798277000 }), {
            status: 200
          });
        }
        if (url.includes("/share/snap")) {
          return new Response(
            JSON.stringify({ state: true, data: { list: [{ fid: "111", n: "a.mkv" }] } }),
            { status: 200 }
          );
        }
        return html200();
      }
    });

    const cookieAdd = await cookieAdapter.addOfflineTasks({ urls: ["magnet:?xt=urn:btih:abc"] });
    expect(cookieAdd.ok).toBe(false);
    expect(cookieAdd.errorCode).toBe("COOKIE_EXPIRED");

    const cookieShare = await cookieAdapter.saveShareLink({ shareUrl: "https://115.com/s/test123" });
    expect(cookieShare.ok).toBe(false);
    expect(cookieShare.errorCode).toBe("COOKIE_EXPIRED");

    const cookieList = await cookieAdapter.listOfflineTasks(1);
    expect(cookieList.ok).toBe(false);
    expect(cookieList.errorCode).toBe("COOKIE_EXPIRED");
  });

  it("REQ-11: normalizes numeric fid/cid in /share/snap and paginates multi-page shares", async () => {
    const store = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    let receivedFileIds = "";
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/share/snap") && url.includes("offset=0")) {
        const list = Array.from({ length: 100 }, (_, i) => ({
          fid: 100000 + i,
          n: `ep-${i + 1}.mkv`
        }));
        return new Response(
          JSON.stringify({
            state: 1,
            data: { count: 105, shareinfo: { share_title: "海贼王全集" }, list }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/share/snap") && url.includes("offset=100")) {
        const list = Array.from({ length: 5 }, (_, i) => ({
          cid: 200000 + i,
          n: `extra-dir-${i + 1}`
        }));
        return new Response(
          JSON.stringify({
            state: 1,
            data: { count: 105, list }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/share/receive")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        receivedFileIds = params.get("file_id") ?? "";
        return new Response(JSON.stringify({ state: 1 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const adapter = new Pan115OfflineAdapter({ secretStore: store, fetchImpl: fetchMock });
    const res = await adapter.saveShareLink({ shareUrl: "https://115cdn.com/s/swonepiece?password=ab12" });

    expect(res.ok).toBe(true);
    expect(res.receivedCount).toBe(105);
    expect(receivedFileIds.split(",").length).toBe(105);
    expect(receivedFileIds).toContain("100000");
    expect(receivedFileIds).toContain("200004");
  });

  it("REQ-11: deduplicates concurrent Open API token refresh and auto-refreshes listOfflineTasks with single-retry cap", async () => {
    const store = new MemorySecretStore({
      PAN115_ACCESS_TOKEN: "expired-tok",
      PAN115_REFRESH_TOKEN: "ref-tok-1"
    });

    let refreshCalls = 0;
    let listCalls = 0;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/open/refreshToken")) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({
            state: 1,
            data: { access_token: "refreshed-tok-2", refresh_token: "ref-tok-2" }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/open/offline/get_task_list")) {
        listCalls += 1;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === "Bearer expired-tok") {
          return new Response(JSON.stringify({ state: false, code: 40140116, message: "expired" }), {
            status: 200
          });
        }
        return new Response(
          JSON.stringify({ state: true, data: { count: 1, tasks: [{ info_hash: "h1", name: "ok.mkv", status: 2, percentDone: 100 }] } }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const adapter = new Pan115OfflineAdapter({ secretStore: store, fetchImpl: fetchMock });
    const [r1, r2] = await Promise.all([adapter.listOfflineTasks(1), adapter.listOfflineTasks(1)]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(refreshCalls).toBe(1);
    expect(listCalls).toBe(4);

    // Single-retry cap: if refreshed token STILL returns 40140116, fail cleanly without looping
    const loopStore = new MemorySecretStore({
      PAN115_ACCESS_TOKEN: "always-bad",
      PAN115_REFRESH_TOKEN: "ref-bad"
    });
    let loopRefreshCount = 0;
    const loopAdapter = new Pan115OfflineAdapter({
      secretStore: loopStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/open/refreshToken")) {
          loopRefreshCount += 1;
          return new Response(JSON.stringify({ state: 1, data: { access_token: "still-bad" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: false, code: 40140116, message: "still invalid" }), { status: 200 });
      }
    });
    const loopRes = await loopAdapter.listOfflineTasks(1);
    expect(loopRes.ok).toBe(false);
    expect(loopRes.errorCode).toBe(PAN115_AUTH_EXPIRED_CODE);
    expect(loopRefreshCount).toBe(1);
  });

  it("REQ-13: inspectShareLink verifies live shares, flags canceled 4100010 shares, and fails open without cookie or on network errors", async () => {
    const emptyAdapter = new Pan115OfflineAdapter({
      secretStore: new MemorySecretStore(),
      fetchImpl: async () => {
        throw new Error("should not call fetch without cookie");
      }
    });
    expect(await emptyAdapter.inspectShareLink("https://115.com/s/sw123?password=ab12")).toEqual({
      checked: false,
      alive: true
    });

    const cookieStore = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });
    const adapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("share_code=swalive")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: {
                count: 2,
                shareinfo: { share_title: "沙丘2 2024 4K REMUX" },
                list: [
                  { fid: "1", n: "a.mkv", s: 30 * 1024 ** 3 },
                  { fid: "2", n: "b.srt", s: 1024 }
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (url.includes("share_code=swdead")) {
          return new Response(
            JSON.stringify({ state: false, errno: 4100010, error: "分享已取消" }),
            { status: 200 }
          );
        }
        if (url.includes("share_code=swpwd")) {
          return new Response(
            JSON.stringify({ state: false, errno: 4100008, error: "请输入访问码" }),
            { status: 200 }
          );
        }
        if (url.includes("share_code=swfolder")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: {
                count: 2,
                shareinfo: { share_title: "沙丘2 蓝光目录" },
                list: [
                  { cid: "999888", n: "BDMV", s: 0 },
                  { fid: "111222", n: "README.txt", s: 512 }
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (url.includes("share_code=swexpiredcookie")) {
          return new Response(
            JSON.stringify({ state: false, errno: 99, error: "请重新登录" }),
            { status: 200 }
          );
        }
        if (url.includes("share_code=swhtml")) {
          return new Response("<html>login</html>", { status: 200 });
        }
        throw new Error("network timeout");
      }
    });

    const live = await adapter.inspectShareLink("https://anxia.com/s/swalive?password=p9c5");
    expect(live.checked).toBe(true);
    expect(live.alive).toBe(true);
    expect(live.shareTitle).toBe("沙丘2 2024 4K REMUX");
    expect(live.fileCount).toBe(2);
    expect(live.totalSizeBytes).toBe(30 * 1024 ** 3 + 1024);
    expect(live.fileNames).toEqual(["a.mkv", "b.srt"]);

    const dead = await adapter.inspectShareLink("https://115.com/s/swdead?password=u796");
    expect(dead.checked).toBe(true);
    expect(dead.alive).toBe(false);
    expect(dead.errorCode).toBe("4100010");

    // Live password-protected share without supplied receive_code must fail open (NOT deleted!)
    expect(await adapter.inspectShareLink("https://115.com/s/swpwd")).toEqual({
      checked: false,
      alive: true
    });

    // Root folder + small README.txt must NOT misreport 512 B as totalSizeBytes
    const folderShare = await adapter.inspectShareLink("https://115.com/s/swfolder?password=1234");
    expect(folderShare.checked).toBe(true);
    expect(folderShare.alive).toBe(true);
    expect(folderShare.totalSizeBytes).toBeUndefined();

    // Expired cookie / HTML 200 / network error must fail open
    expect(await adapter.inspectShareLink("https://115.com/s/swexpiredcookie?password=1111")).toEqual({
      checked: false,
      alive: true
    });
    expect(await adapter.inspectShareLink("https://115.com/s/swhtml?password=1111")).toEqual({
      checked: false,
      alive: true
    });
    expect(await adapter.inspectShareLink("https://115.com/s/swtimeout?password=1111")).toEqual({
      checked: false,
      alive: true
    });

    // SSRF guard rejects non-115 webApiBaseUrl
    const ssrfAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      webApiBaseUrl: "https://evil.example.com",
      fetchImpl: async () => new Response("{}", { status: 200 })
    });
    await expect(ssrfAdapter.inspectShareLink("https://115.com/s/swalive?password=p9c5")).rejects.toThrow(
      /SSRF Guard/
    );
  });
});
