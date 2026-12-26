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

  it("REQ-16: ensureFolderPath reuses existing folder, creates missing Season folder, and recovers on duplicate race", async () => {
    const cookieStore = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    const addBodies: string[] = [];
    let seasonListCount = 0;

    const adapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: [
                { cid: "1001", n: "三体" },
                { fid: "999", cid: "1001", n: "movie.mkv" }
              ]
            }),
            { status: 200 }
          );
        }
        if (url.includes("/files?") && url.includes("cid=1001")) {
          seasonListCount += 1;
          return new Response(
            JSON.stringify({
              state: true,
              data: seasonListCount === 1 ? [] : [{ cid: "2002", n: "Season 01" }]
            }),
            { status: 200 }
          );
        }
        if (url.includes("/files/add")) {
          addBodies.push(String(init?.body ?? ""));
          if (addBodies.length === 1) {
            return new Response(JSON.stringify({ state: true, cid: "2001" }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ state: false, errno: 20004, error: "目录名称已存在" }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      }
    });

    const res = await adapter.ensureFolderPath("/三体/Season 01", "0");
    expect(res.ok).toBe(true);
    expect(res.targetCid).toBe("2001");
    expect(res.reusedSegments).toEqual(["三体"]);
    expect(res.createdSegments).toEqual(["Season 01"]);
    expect(addBodies[0]).toContain("pid=1001");
    expect(addBodies[0]).toContain("cname=Season+01");

    // Duplicate-folder race (errno 20004) re-lists and reuses existing cid=2002
    seasonListCount = 0;
    const raceRes = await adapter.ensureFolderPath("/三体/Season 01", "0");
    expect(raceRes.ok).toBe(true);
    expect(raceRes.targetCid).toBe("2002");
    expect(raceRes.reusedSegments).toEqual(["三体", "Season 01"]);

    // Missing credentials and HTML 200 expire cleanly
    const noCredAdapter = new Pan115OfflineAdapter({ secretStore: new MemorySecretStore() });
    const missing = await noCredAdapter.ensureFolderPath("/三体/Season 01");
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe("MISSING_CREDENTIALS");

    const htmlAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async () => new Response("<!doctype html><html>login</html>", { status: 200 })
    });
    const expired = await htmlAdapter.ensureFolderPath("/三体/Season 01");
    expect(expired.ok).toBe(false);
    expect(expired.errorCode).toBe("COOKIE_EXPIRED");
  });

  it("REQ-16: saveSeasonPack puts scattered 115 shares + magnet offline task into the exact same folder cid and aborts on auth expiry", async () => {
    const cookieStore = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    const receiveCids: string[] = [];
    const offlineCids: string[] = [];

    const adapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
        }
        if (url.includes("/files/add")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          return new Response(
            JSON.stringify({ state: true, cid: body.get("cname") === "Season 01" ? "3002" : "3001" }),
            { status: 200 }
          );
        }
        if (url.includes("/files?") && url.includes("cid=3001")) {
          return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
        }
        if (url.includes("/share/snap")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: { shareinfo: { share_title: "Part" }, list: [{ fid: "555", n: "ep.mkv" }] }
            }),
            { status: 200 }
          );
        }
        if (url.includes("/share/receive")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          receiveCids.push(body.get("cid") ?? "");
          return new Response(JSON.stringify({ state: true }), { status: 200 });
        }
        if (url.includes("ct=offline&ac=space")) {
          return new Response(JSON.stringify({ state: true, sign: "sig-ok", time: 1798277000 }), {
            status: 200
          });
        }
        if (url.includes("ct=lixian&ac=add_task_urls")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          offlineCids.push(body.get("wp_path_id") ?? "");
          return new Response(
            JSON.stringify({ state: true, result: [{ state: true, info_hash: "mag1" }] }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      }
    });

    const packRes = await adapter.saveSeasonPack({
      folderPath: "/三体/Season 01",
      items: [
        { candidateIndex: 1, url: "https://115.com/s/swpart1?password=aaaa", label: "E01-E12" },
        { candidateIndex: 2, url: "https://115cdn.com/s/swpart2?password=bbbb", label: "E13-E24" },
        { candidateIndex: 3, url: "magnet:?xt=urn:btih:ABCDEF1234567890", label: "SP" }
      ],
      confirmedManualReview: true
    });

    expect(packRes.ok).toBe(true);
    expect(packRes.targetCid).toBe("3002");
    expect(packRes.succeededCount).toBe(3);
    expect(packRes.failedCount).toBe(0);
    expect(receiveCids).toEqual(["3002", "3002"]);
    expect(offlineCids).toEqual(["3002"]);

    // Mid-batch auth expiry aborts remaining items immediately
    let snapCalls = 0;
    const expireMidAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(JSON.stringify({ state: true, data: [{ cid: "3002", n: "S1" }] }), {
            status: 200
          });
        }
        if (url.includes("/share/snap")) {
          snapCalls += 1;
          return new Response(JSON.stringify({ state: false, errno: 99, error: "请重新登录" }), {
            status: 200
          });
        }
        return new Response("{}", { status: 404 });
      }
    });

    const abortRes = await expireMidAdapter.saveSeasonPack({
      folderPath: "/S1",
      items: [
        { candidateIndex: 1, url: "https://115.com/s/sw1?password=aaaa" },
        { candidateIndex: 2, url: "https://115.com/s/sw2?password=bbbb" },
        { candidateIndex: 3, url: "magnet:?xt=urn:btih:ABCDEF1234567890" }
      ]
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.errorCode).toBe("COOKIE_EXPIRED");
    expect(abortRes.succeededCount).toBe(0);
    expect(abortRes.failedCount).toBe(3); // aborted + all remaining skipped items accounted for
    expect(abortRes.itemResults).toHaveLength(3);
    expect(snapCalls).toBe(1);

    // listSubfolders paginates across >200 folders and duplicate-recovery propagates COOKIE_EXPIRED
    const pagedAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("offset=0")) {
          const data = Array.from({ length: 200 }, (_, i) => ({ cid: String(1000 + i), n: `dir-${i}` }));
          return new Response(JSON.stringify({ state: true, count: 201, data }), { status: 200 });
        }
        if (url.includes("offset=200")) {
          return new Response(
            JSON.stringify({ state: true, count: 201, data: [{ cid: "2201", n: "目标剧集" }] }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      }
    });
    const pagedRes = await pagedAdapter.ensureFolderPath("/目标剧集", "0");
    expect(pagedRes.ok).toBe(true);
    expect(pagedRes.targetCid).toBe("2201");
    expect(pagedRes.reusedSegments).toEqual(["目标剧集"]);

    let dupListCalls = 0;
    const dupExpiredAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/files?")) {
          dupListCalls += 1;
          if (dupListCalls === 1) return new Response(JSON.stringify({ state: true, data: [] }), { status: 200 });
          return new Response(JSON.stringify({ state: false, errno: 99, error: "请重新登录" }), { status: 200 });
        }
        if (url.includes("/files/add")) {
          return new Response(JSON.stringify({ state: false, errno: 20004, error: "已存在" }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const dupExpired = await dupExpiredAdapter.ensureFolderPath("/目标剧集", "0");
    expect(dupExpired.ok).toBe(false);
    expect(dupExpired.errorCode).toBe("COOKIE_EXPIRED");

    // Partial offline failure reports exact per-item succeeded/failed counts
    let offlineCall = 0;
    const partialOfflineAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/files?")) return new Response(JSON.stringify({ state: true, data: [{ cid: "99", n: "S1" }] }), { status: 200 });
        if (url.includes("ct=offline&ac=space")) return new Response(JSON.stringify({ state: true, sign: "s", time: 1 }), { status: 200 });
        if (url.includes("ct=lixian&ac=add_task_urls")) {
          offlineCall += 1;
          if (offlineCall === 1) {
            return new Response(JSON.stringify({ state: true, result: [{ state: true, info_hash: "ok1" }] }), { status: 200 });
          }
          return new Response(JSON.stringify({ state: true, result: [{ state: false, errcode: 10008, error_msg: "duplicate" }] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const partialRes = await partialOfflineAdapter.saveSeasonPack({
      folderPath: "/S1",
      items: [
        { candidateIndex: 1, url: "magnet:?xt=urn:btih:1111111111111111" },
        { candidateIndex: 2, url: "magnet:?xt=urn:btih:2222222222222222" }
      ]
    });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.partialSuccess).toBe(true);
    expect(partialRes.succeededCount).toBe(1);
    expect(partialRes.failedCount).toBe(1);
  });

  it("REQ-18: supports smart alias/year/season folder matching, selective in-share episode filtering (1-level wrapper descent), NO_MATCHING_EPISODES, and stale targetCidOverride recovery", async () => {
    const cookieStore = new MemorySecretStore({
      PAN115_COOKIE: "UID=12345_A1_1798276256; CID=cidsecret1234567890; SEID=seidsecret1234567890"
    });

    // 1. Smart alias + year suffix + season naming variant ("三体" matches "三体 (2023)", "Season 01" matches "第1季")
    const aliasAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(
            JSON.stringify({ state: true, data: [{ cid: "501", n: "三体 (2023) {tmdb-108545}" }] }),
            { status: 200 }
          );
        }
        if (url.includes("/files?") && url.includes("cid=501")) {
          return new Response(
            JSON.stringify({ state: true, data: [{ cid: "502", n: "第1季" }] }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected folder creation call: ${url}`);
      }
    });
    const aliasRes = await aliasAdapter.ensureFolderPath("/三体/Season 01", "0", {
      segmentAliases: [["Three-Body"], []]
    });
    expect(aliasRes.ok).toBe(true);
    expect(aliasRes.targetCid).toBe("502");
    expect(aliasRes.createdSegments).toEqual([]);
    expect(aliasRes.reusedSegments).toEqual(["三体 (2023) {tmdb-108545}", "第1季"]);

    // 2. Selective in-share episode filtering with 1-level wrapper folder descent
    let receivedFileIds = "";
    const selectiveAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/share/snap") && url.includes("cid=0")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: { count: 1, shareinfo: { share_title: "三体 更新至4集" }, list: [{ cid: "990", n: "三体 S01" }] }
            }),
            { status: 200 }
          );
        }
        if (url.includes("/share/snap") && url.includes("cid=990")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: {
                count: 4,
                list: [
                  { fid: "11", n: "Three.Body.S01E01.mkv" },
                  { fid: "12", n: "Three.Body.S01E02.mkv" },
                  { fid: "13", n: "Three.Body.S01E03.mkv" },
                  { fid: "14", n: "Three.Body.S01E04.mkv" }
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (url.includes("/share/receive")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          receivedFileIds = body.get("file_id") ?? "";
          return new Response(JSON.stringify({ state: true }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const filtered = await selectiveAdapter.saveShareLink({
      shareUrl: "https://115.com/s/swrolling?password=ab12",
      targetCid: "502",
      episodeFrom: 3
    });
    expect(filtered.ok).toBe(true);
    expect(filtered.filteredByEpisodeRange).toBe(true);
    expect(filtered.receivedCount).toBe(2);
    expect(filtered.skippedCount).toBe(2);
    expect(receivedFileIds).toBe("13,14");

    // 3. NO_MATCHING_EPISODES skips share cleanly when only E01-E02 exist and episodeFrom=5
    const noMatch = await selectiveAdapter.saveShareLink({
      shareUrl: "https://115.com/s/swrolling?password=ab12",
      targetCid: "502",
      episodeFrom: 5
    });
    expect(noMatch.ok).toBe(false);
    expect(noMatch.errorCode).toBe("NO_MATCHING_EPISODES");

    // 4. Stale targetCidOverride triggers fallback ensureFolderPath and returns staleCidForgotten
    let receivedCid = "";
    const staleAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/files?") && url.includes("cid=404404")) {
          return new Response(JSON.stringify({ state: false, errno: 50038, error: "目录不存在" }), { status: 200 });
        }
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(JSON.stringify({ state: true, data: [{ cid: "601", n: "三体" }] }), { status: 200 });
        }
        if (url.includes("/files?") && url.includes("cid=601")) {
          return new Response(JSON.stringify({ state: true, data: [{ cid: "602", n: "Season 01" }] }), { status: 200 });
        }
        if (url.includes("/share/snap")) {
          return new Response(JSON.stringify({ state: true, data: { list: [{ fid: "71", n: "E03.mkv" }] } }), { status: 200 });
        }
        if (url.includes("/share/receive")) {
          receivedCid = new URLSearchParams(String(init?.body ?? "")).get("cid") ?? "";
          return new Response(JSON.stringify({ state: true }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const recovered = await staleAdapter.saveSeasonPack({
      folderPath: "/三体/Season 01",
      targetCidOverride: "404404",
      items: [{ url: "https://115.com/s/swnew?password=1234" }]
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.staleCidForgotten).toBe("404404");
    expect(recovered.targetCid).toBe("602");
    expect(receivedCid).toBe("602");

    // F4: checkFolderExists MUST return ok:false (NOT exists:false) on HTTP 500 / HTML 200 / MISSING_CREDENTIALS
    const http500Adapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async () =>
        new Response(JSON.stringify({ state: false, errno: 500, error: "server busy" }), { status: 500 })
    });
    const check500 = await http500Adapter.checkFolderExists("920");
    expect(check500.ok).toBe(false);
    expect(check500.exists).toBe(false);

    const checkHtml = await new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async () => new Response("<html>login</html>", { status: 200 })
    }).checkFolderExists("920");
    expect(checkHtml.ok).toBe(false);
    expect(checkHtml.errorCode).toBe("COOKIE_EXPIRED");

    const checkNoCred = await new Pan115OfflineAdapter({
      secretStore: new MemorySecretStore()
    }).checkFolderExists("920");
    expect(checkNoCred.ok).toBe(false);
    expect(checkNoCred.errorCode).toBe("MISSING_CREDENTIALS");

    // F8: Prefix matching must NOT dump "三体" into "三体 动画版" or "Dune" into "Dune Part Two"
    let createdNames: string[] = [];
    const strictPrefixAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/files?") && url.includes("cid=0")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: [
                { cid: "810", n: "三体 动画版" },
                { cid: "811", n: "Dune Part Two" }
              ]
            }),
            { status: 200 }
          );
        }
        if (url.includes("/files/add")) {
          createdNames.push(new URLSearchParams(String(init?.body ?? "")).get("cname") ?? "");
          return new Response(JSON.stringify({ state: true, cid: "820" }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const sp1 = await strictPrefixAdapter.ensureFolderPath("/三体", "0");
    expect(sp1.targetCid).toBe("820");
    expect(sp1.createdSegments).toEqual(["三体"]);
    createdNames = [];
    const sp2 = await strictPrefixAdapter.ensureFolderPath("/Dune", "0");
    expect(sp2.targetCid).toBe("820");
    expect(createdNames).toEqual(["Dune"]);

    // F10: Wrapper folder descent propagates COOKIE_EXPIRED & fallback saves all when filenames lack episode numbers
    const wrapperExpired = await new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("cid=0")) {
          return new Response(
            JSON.stringify({ state: true, data: { count: 1, list: [{ cid: "990", n: "合集" }] } }),
            { status: 200 }
          );
        }
        return new Response("<html>please login</html>", { status: 200 });
      }
    }).saveShareLink({ shareUrl: "https://115.com/s/swwrap?password=ab12", episodeFrom: 3 });
    expect(wrapperExpired.ok).toBe(false);
    expect(wrapperExpired.errorCode).toBe("COOKIE_EXPIRED");

    let fallbackFileIds = "";
    const noEpNamesAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("/share/snap")) {
          return new Response(
            JSON.stringify({
              state: true,
              data: { count: 2, list: [{ fid: "31", n: "partA.mkv" }, { fid: "32", n: "partB.mkv" }] }
            }),
            { status: 200 }
          );
        }
        if (url.includes("/share/receive")) {
          fallbackFileIds = new URLSearchParams(String(init?.body ?? "")).get("file_id") ?? "";
          return new Response(JSON.stringify({ state: true }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }
    });
    const fallbackRes = await noEpNamesAdapter.saveShareLink({
      shareUrl: "https://115.com/s/swnoep?password=ab12",
      episodeFrom: 3
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.filteredByEpisodeRange).toBeUndefined();
    expect(fallbackFileIds).toBe("31,32");

    // F9: saveSeasonPack with 1 skipped NO_MATCHING_EPISODES share + 1 valid share succeeds cleanly (ok:true)
    const skipPlusValidAdapter = new Pan115OfflineAdapter({
      secretStore: cookieStore,
      fetchImpl: async (url: string) => {
        if (url.includes("/files?")) return new Response(JSON.stringify({ state: true, data: [{ cid: "700", n: "S1" }] }), { status: 200 });
        if (url.includes("swold")) {
          return new Response(
            JSON.stringify({ state: true, data: { count: 2, list: [{ fid: "1", n: "S01E01.mkv" }, { fid: "2", n: "S01E02.mkv" }] } }),
            { status: 200 }
          );
        }
        if (url.includes("swfresh")) {
          return new Response(
            JSON.stringify({ state: true, data: { count: 2, list: [{ fid: "3", n: "S01E03.mkv" }, { fid: "4", n: "S01E04.mkv" }] } }),
            { status: 200 }
          );
        }
        if (url.includes("/share/receive")) return new Response(JSON.stringify({ state: true }), { status: 200 });
        return new Response("{}", { status: 404 });
      }
    });
    const skipPlusValid = await skipPlusValidAdapter.saveSeasonPack({
      folderPath: "/S1",
      episodeFrom: 3,
      items: [
        { url: "https://115.com/s/swold?password=1111" },
        { url: "https://115.com/s/swfresh?password=2222" }
      ]
    });
    expect(skipPlusValid.ok).toBe(true);
    expect(skipPlusValid.partialSuccess).toBe(false);
    expect(skipPlusValid.succeededCount).toBe(1);
    expect(skipPlusValid.failedCount).toBe(0);
    expect(skipPlusValid.itemResults[0]?.skippedNoMatch).toBe(true);
    expect(skipPlusValid.itemResults[1]?.itemNames).toEqual(["S01E03.mkv", "S01E04.mkv"]);
  });
});
