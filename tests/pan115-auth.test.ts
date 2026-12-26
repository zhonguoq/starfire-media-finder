import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCanonical115Cookie,
  Pan115QrAuthManager,
  renderPan115QrLoginHtml,
  startCloudflareQuickTunnel,
  validatePublicTunnelOrigin
} from "../src/adapters/pan115-auth.js";
import { MemorySecretStore } from "../src/security/keychain.js";

const activeManagers: Pan115QrAuthManager[] = [];

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop();
    if (mgr) await mgr.closeActiveSession();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface DispatchedResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

async function dispatch(
  manager: Pan115QrAuthManager,
  opts: {
    method?: string;
    path: string;
    host: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<DispatchedResponse> {
  const reqStream = new PassThrough();
  if (opts.body) {
    reqStream.end(opts.body);
  } else {
    reqStream.end();
  }

  const normalizedHeaders: Record<string, string> = { host: opts.host };
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  const req = Object.assign(reqStream, {
    method: opts.method ?? "GET",
    url: opts.path,
    headers: normalizedHeaders
  }) as unknown as IncomingMessage;

  let statusCode = 200;
  const resHeaders: Record<string, string> = {};
  const chunks: Buffer[] = [];

  const res = {
    setHeader(name: string, value: string | number | readonly string[]) {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    writeHead(code: number, headers?: Record<string, string | number>) {
      statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          resHeaders[k.toLowerCase()] = String(v);
        }
      }
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    }
  } as unknown as ServerResponse;

  await manager.dispatchHttpRequest(req, res);
  return {
    status: statusCode,
    headers: resHeaders,
    text: Buffer.concat(chunks).toString("utf8")
  };
}

describe("REQ-11: 115 Localhost QR-Code Login Webpage & Keychain Persistence", () => {
  it("runs zero-AppID Cookie QR login end-to-end on 127.0.0.1, enforces token/Origin/Host security, saves PAN115_COOKIE to Keychain, and never leaks secrets", async () => {
    const store = new MemorySecretStore();
    let pollCalls = 0;

    const fakeUid = "987654321_A1_1798276256";
    const fakeCid = "cidsecret1234567890abcdef";
    const fakeSeid = "seidsecret9876543210fedcba";
    const fakeKid = "kidsecret1122334455667788";

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("qrcodeapi.115.com/api/1.0/alipaymini/1.0/token/")) {
        return new Response(
          JSON.stringify({
            state: 1,
            code: 0,
            data: {
              uid: "qr-uid-001",
              time: 1798276256,
              sign: "qr-sign-001",
              qrcode: "https://115.com/scan/dg-qr-uid-001"
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("qrcodeapi.115.com/get/status/")) {
        pollCalls += 1;
        const status = pollCalls === 1 ? 1 : 2;
        return new Response(
          JSON.stringify({
            state: 1,
            code: 0,
            data: { status, msg: status === 1 ? "scanned" : "confirmed" }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("passportapi.115.com/app/1.0/alipaymini/1.0/login/qrcode")) {
        expect(init?.method).toBe("POST");
        const body = String(init?.body ?? "");
        expect(body).toContain("account=qr-uid-001");
        expect(body).toContain("app=alipaymini");
        return new Response(
          JSON.stringify({
            state: 1,
            code: 0,
            data: {
              user_id: 987654321,
              user_name: "StarfireUser",
              cookie: {
                UID: fakeUid,
                CID: fakeCid,
                SEID: fakeSeid,
                KID: fakeKid
              }
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("{}", { status: 404 });
    });

    const openBrowserMock = vi.fn(async () => true);

    const manager = new Pan115QrAuthManager({
      secretStore: store,
      fetchImpl: fetchMock,
      pollIntervalMs: 30,
      postSuccessLingerMs: 5000,
      openBrowserImpl: openBrowserMock
    });
    activeManagers.push(manager);

    const started = await manager.startSession({ mode: "cookie", app: "alipaymini" });
    expect(started.active).toBe(true);
    expect(started.browserOpened).toBe(true);
    expect(started.loginUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?s=[a-f0-9]{48}$/);
    expect(openBrowserMock).toHaveBeenCalledWith(started.loginUrl);

    const parsedUrl = new URL(started.loginUrl!);
    const sessionToken = parsedUrl.searchParams.get("s")!;
    const host = parsedUrl.host;

    // 1) Missing, wrong, or query-only session token on /api/* must be rejected with 401
    const unauthRes = await dispatch(manager, { path: "/api/state", host });
    expect(unauthRes.status).toBe(401);

    const queryOnlyApiRes = await dispatch(manager, { path: `/api/state?s=${sessionToken}`, host });
    expect(queryOnlyApiRes.status).toBe(401);

    const badTokenRes = await dispatch(manager, {
      path: "/api/state",
      host,
      headers: { "X-Starfire-Token": "0".repeat(48) }
    });
    expect(badTokenRes.status).toBe(401);

    // 2) Cross-origin POST & DNS-rebinding Host must be rejected with 403
    const evilOriginRes = await dispatch(manager, {
      method: "POST",
      path: "/api/cancel",
      host,
      headers: {
        "X-Starfire-Token": sessionToken,
        Origin: "https://evil.example.com"
      }
    });
    expect(evilOriginRes.status).toBe(403);

    const evilHostRes = await dispatch(manager, {
      path: `/api/state`,
      host: "attacker.example.com:80",
      headers: { "X-Starfire-Token": sessionToken }
    });
    expect(evilHostRes.status).toBe(403);

    // 3) Authorized HTML page renders crisp inline SVG QR code and strict security headers
    const pageRes = await dispatch(manager, {
      path: `/?s=${sessionToken}`,
      host
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers["x-frame-options"]).toBe("DENY");
    expect(pageRes.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(pageRes.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(pageRes.headers["content-security-policy"]).toContain("base-uri 'none'");
    expect(pageRes.headers["content-security-policy"]).toContain("form-action 'none'");
    expect(pageRes.text).toContain("<svg");
    expect(pageRes.text).toContain("Starfire · 115 扫码登录");

    // 4) Wait for background poller to complete scan -> confirm -> Keychain save
    await waitFor(() => manager.getStatus().status === "authorized");

    const finalStateRes = await dispatch(manager, {
      path: "/api/state",
      host,
      headers: { "X-Starfire-Token": sessionToken }
    });
    expect(finalStateRes.status).toBe(200);
    const finalJson = JSON.parse(finalStateRes.text) as {
      status: string;
      savedKeys: string[];
      accountLabel?: string;
    };

    expect(finalJson.status).toBe("authorized");
    expect(finalJson.savedKeys).toEqual(["PAN115_COOKIE"]);
    expect(finalJson.accountLabel).toBe("St***r");

    // Raw cookie secrets must NEVER appear in HTTP responses or manager snapshots
    expect(finalStateRes.text).not.toContain(fakeUid);
    expect(finalStateRes.text).not.toContain(fakeCid);
    expect(finalStateRes.text).not.toContain(fakeSeid);
    expect(finalStateRes.text).not.toContain(fakeKid);

    // Secret store must hold the canonical cookie string
    const storedCookie = await store.getSecret("PAN115_COOKIE");
    expect(storedCookie).toBe(
      `UID=${fakeUid}; CID=${fakeCid}; SEID=${fakeSeid}; KID=${fakeKid}`
    );
  });

  it("supports refreshing QR code to another channel and manual cancel closing the HTTP server", async () => {
    const store = new MemorySecretStore();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/1.0/alipaymini/1.0/token/")) {
        return new Response(
          JSON.stringify({
            state: 1,
            data: { uid: "uid-ali", time: 100, sign: "sig-ali", qrcode: "https://115.com/scan/dg-uid-ali" }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/1.0/wechatmini/1.0/token/")) {
        return new Response(
          JSON.stringify({
            state: 1,
            data: { uid: "uid-wx", time: 101, sign: "sig-wx", qrcode: "https://115.com/scan/dg-uid-wx" }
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
      return new Response("{}", { status: 404 });
    });

    const manager = new Pan115QrAuthManager({
      secretStore: store,
      fetchImpl: fetchMock,
      pollIntervalMs: 200,
      openBrowserImpl: async () => false
    });
    activeManagers.push(manager);

    const started = await manager.startSession({ openBrowser: false });
    const parsedUrl = new URL(started.loginUrl!);
    const token = parsedUrl.searchParams.get("s")!;
    const host = parsedUrl.host;

    const refreshRes = await dispatch(manager, {
      method: "POST",
      path: "/api/refresh",
      host,
      headers: {
        "Content-Type": "application/json",
        "X-Starfire-Token": token
      },
      body: JSON.stringify({ app: "wechatmini" })
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = JSON.parse(refreshRes.text) as { app: string; qrSvg?: string };
    expect(refreshed.app).toBe("wechatmini");
    expect(refreshed.qrSvg).toContain("<svg");

    const cancelRes = await dispatch(manager, {
      method: "POST",
      path: "/api/cancel",
      host,
      headers: { "X-Starfire-Token": token }
    });
    expect(cancelRes.status).toBe(200);
    expect(manager.getStatus().active).toBe(false);
    expect(manager.getStatus().status).toBe("canceled");

    // Subsequent requests after close return 410 session_closed
    const afterClose = await dispatch(manager, {
      path: "/api/state",
      host,
      headers: { "X-Starfire-Token": token }
    });
    expect(afterClose.status).toBe(410);
  });

  it("supports Official Open API PKCE QR login flow and stores access + refresh tokens in Keychain", async () => {
    const store = new MemorySecretStore({ PAN115_CLIENT_ID: "100195123" });
    let capturedChallenge = "";
    let capturedVerifier = "";

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("passportapi.115.com/open/authDeviceCode")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("client_id")).toBe("100195123");
        expect(params.get("code_challenge_method")).toBe("sha256");
        capturedChallenge = params.get("code_challenge") ?? "";
        expect(capturedChallenge.length).toBeGreaterThan(20);
        return new Response(
          JSON.stringify({
            state: 1,
            data: { uid: "open-uid-99", time: 200, sign: "open-sign-99", qrcode: "https://115.com/scan/dg-open-uid-99" }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("qrcodeapi.115.com/get/status/")) {
        return new Response(JSON.stringify({ state: 1, data: { status: 2 } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }

      if (url.includes("passportapi.115.com/open/deviceCodeToToken")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("uid")).toBe("open-uid-99");
        capturedVerifier = params.get("code_verifier") ?? "";
        const expectedChallenge = createHash("sha256").update(capturedVerifier).digest("base64url");
        expect(capturedChallenge).toBe(expectedChallenge);
        return new Response(
          JSON.stringify({
            state: 1,
            data: {
              access_token: "open-access-token-secret-xyz",
              refresh_token: "open-refresh-token-secret-abc"
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("{}", { status: 404 });
    });

    const manager = new Pan115QrAuthManager({
      secretStore: store,
      fetchImpl: fetchMock,
      pollIntervalMs: 20,
      postSuccessLingerMs: 5000,
      openBrowserImpl: async () => false
    });
    activeManagers.push(manager);

    await manager.startSession({ mode: "openapi", openBrowser: false });
    await waitFor(() => manager.getStatus().status === "authorized");

    const status = manager.getStatus();
    expect(status.savedKeys).toEqual(["PAN115_ACCESS_TOKEN", "PAN115_REFRESH_TOKEN"]);
    expect(JSON.stringify(status)).not.toContain("open-access-token-secret-xyz");
    expect(JSON.stringify(status)).not.toContain("open-refresh-token-secret-abc");

    expect(await store.getSecret("PAN115_ACCESS_TOKEN")).toBe("open-access-token-secret-xyz");
    expect(await store.getSecret("PAN115_REFRESH_TOKEN")).toBe("open-refresh-token-secret-abc");
  });

  it("renders valid QR login HTML whose inline script executes cleanly in node:vm and wires 2-step mobile save/scan buttons", async () => {
    const qrContent = "https://115.com/scan/dg-mobile-jump-001";
    const html = renderPan115QrLoginHtml({
      sessionToken: "a".repeat(48),
      initialMode: "cookie",
      initialApp: "alipaymini",
      remoteAccess: "tunnel",
      initialStatus: "waiting",
      initialMessage: "请用手机 115 App 扫码",
      initialQrSvg: "<svg></svg>",
      initialQrContent: qrContent,
      hasClientId: false,
      expiresAtIso: "18:30:00"
    });

    expect(html).toContain("手机远程安全通道");
    expect(html).toContain("① 保存二维码图片到相册");
    expect(html).toContain("② 打开 115 扫一扫");
    expect(html).not.toContain("oof.disk://openurl/");

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeDefined();

    const listeners = new Map<string, () => void | Promise<void>>();
    const makeEl = (id: string) => ({
      className: "",
      textContent: "",
      innerHTML: id === "qrSvgWrap" ? "<svg></svg>" : "",
      disabled: false,
      src: "",
      classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      addEventListener: (ev: string, fn: () => void | Promise<void>) => {
        if (ev === "click") listeners.set(id, fn);
      },
      querySelectorAll: () => []
    });

    const fakeWindow = { location: { href: "" } };
    const fetchCalls: string[] = [];
    const fakeFetch = async (url: string) => {
      fetchCalls.push(url);
      if (url === "/api/refresh") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "waiting",
            app: "wechatmini",
            qrSvg: "<svg><rect/></svg>",
            qrContent: "https://115.com/scan/dg-refreshed-002"
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ status: "waiting" }) };
    };

    expect(() =>
      runInNewContext(scriptMatch![1]!, {
        window: fakeWindow,
        document: { getElementById: (id: string) => makeEl(id) },
        fetch: fakeFetch,
        setTimeout: () => 0
      })
    ).not.toThrow();

    // Refresh works cleanly without throwing
    listeners.get("refreshBtn")?.();
    await new Promise((r) => setTimeout(r, 15));

    // saveQrBtn must NEVER call fetch("data:...") (which violates connect-src 'self' CSP)
    await listeners.get("saveQrBtn")?.();
    expect(fetchCalls.some((u) => u.startsWith("data:"))).toBe(false);

    listeners.get("openScanBtn")?.();
    expect(fakeWindow.location.href).toBe("oof.disk://scan");

    expect(
      buildCanonical115Cookie(
        undefined,
        "UID=123_A1_999; Path=/, CID=cid123456789012; Path=/, SEID=seid123456789012; Path=/"
      )
    ).toBe("UID=123_A1_999; CID=cid123456789012; SEID=seid123456789012");
  });

  it("REQ-12: validates tunnel origins strictly, tests startCloudflareQuickTunnel process lifecycle with mock binary, and tears down tunnels on cancel/completion/TTL/overlap/error", async () => {
    expect(validatePublicTunnelOrigin("https://happy-cat-123.trycloudflare.com").host).toBe(
      "happy-cat-123.trycloudflare.com"
    );
    expect(validatePublicTunnelOrigin("https://5d900bc9ad79e2.app.lhr.life").host).toBe(
      "5d900bc9ad79e2.app.lhr.life"
    );
    expect(() => validatePublicTunnelOrigin("https://api.trycloudflare.com")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://login.trycloudflare.com")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://admin.lhr.life")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://happy-cat-123.trycloudflare.com:8443")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://happy-cat-123.trycloudflare.com/tunnel")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://-bad-.trycloudflare.com")).toThrow();
    expect(() => validatePublicTunnelOrigin("http://happy-cat-123.trycloudflare.com")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://evil.example.com")).toThrow();
    expect(() => validatePublicTunnelOrigin("https://trycloudflare.com.evil.com")).toThrow();

    // Direct unit tests for startCloudflareQuickTunnel: rejects non-loopback target, skips api.trycloudflare.com log URLs, resolves valid URL, and kills process on stop()
    await expect(startCloudflareQuickTunnel("http://192.168.1.5:8080")).rejects.toThrow(
      /127\.0\.0\.1/
    );

    const tmpBinDir = mkdtempSync(join(tmpdir(), "starfire-cf-mock-"));
    const prevBin = process.env.CLOUDFLARED_BIN;
    try {
      // Case A: emits api.trycloudflare.com error log then exits -> must FAIL (never false-match api.trycloudflare.com!)
      const failScript = join(tmpBinDir, "cf-fail.sh");
      writeFileSync(
        failScript,
        '#!/bin/sh\necho \'ERR Post "https://api.trycloudflare.com/tunnel": 429 Too Many Requests\' >&2\nexit 1\n',
        "utf8"
      );
      chmodSync(failScript, 0o755);
      process.env.CLOUDFLARED_BIN = failScript;
      await expect(startCloudflareQuickTunnel("http://127.0.0.1:18888", 3000)).rejects.toThrow(
        /429 Too Many Requests/
      );

      // Case B: emits api.trycloudflare.com first, then valid tunnel URL followed by >8KB of trailing output (regression for large stdout chunks like localhost.run QR banner)
      const okScript = join(tmpBinDir, "cf-ok.sh");
      writeFileSync(
        okScript,
        '#!/bin/sh\necho \'INF connecting https://api.trycloudflare.com/tunnel\' >&2\nprintf \'INF |  https://good-slug-42.trycloudflare.com  |\\n%9000s\\n\' "" >&2\nsleep 30\n',
        "utf8"
      );
      chmodSync(okScript, 0o755);
      process.env.CLOUDFLARED_BIN = okScript;
      const handle = await startCloudflareQuickTunnel("http://127.0.0.1:18888", 3000);
      expect(handle.publicOrigin).toBe("https://good-slug-42.trycloudflare.com");
      await Promise.all([handle.stop(), handle.stop()]);
    } finally {
      if (prevBin === undefined) delete process.env.CLOUDFLARED_BIN;
      else process.env.CLOUDFLARED_BIN = prevBin;
      rmSync(tmpBinDir, { recursive: true, force: true });
    }

    const store = new MemorySecretStore();
    const stopTunnelMock = vi.fn(async () => {});
    const openBrowserMock = vi.fn(async () => true);
    let tokenSeq = 0;

    const manager = new Pan115QrAuthManager({
      secretStore: store,
      pollIntervalMs: 250,
      cancelCloseDelayMs: 5,
      openBrowserImpl: openBrowserMock,
      startTunnelImpl: async (localBaseUrl) => {
        expect(localBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        return {
          publicOrigin: "https://starfire-demo-99.trycloudflare.com",
          stop: stopTunnelMock
        };
      },
      fetchImpl: async (url: string) => {
        if (url.includes("/token/")) {
          tokenSeq += 1;
          return new Response(
            JSON.stringify({
              state: 1,
              data: {
                uid: `tun-uid-${tokenSeq}`,
                time: 500 + tokenSeq,
                sign: `tun-sig-${tokenSeq}`,
                qrcode: `https://115.com/scan/dg-tun-uid-${tokenSeq}`
              }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
      }
    });
    activeManagers.push(manager);

    const started = await manager.startSession({ remoteAccess: "tunnel" });
    expect(started.remoteAccess).toBe("tunnel");
    expect(started.publicLoginUrl).toMatch(
      /^https:\/\/starfire-demo-99\.trycloudflare\.com\/\?s=[a-f0-9]{48}$/
    );
    expect(started.loginUrl).toBe(started.publicLoginUrl);
    expect(started.localLoginUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?s=[a-f0-9]{48}$/);
    expect(openBrowserMock).not.toHaveBeenCalled();

    const token = new URL(started.publicLoginUrl!).searchParams.get("s")!;
    const tunnelHost = "starfire-demo-99.trycloudflare.com";
    const tunnelOrigin = "https://starfire-demo-99.trycloudflare.com";

    // Exact tunnel Host + Origin succeed
    const rootRes = await dispatch(manager, { path: `/?s=${token}`, host: tunnelHost });
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers["content-security-policy"]).toContain("img-src 'self' data: blob:");
    expect(rootRes.text).toContain("<svg");
    expect(rootRes.text).toContain("① 保存二维码图片到相册");
    expect(rootRes.text).toContain("② 打开 115 扫一扫");

    // Arbitrary other trycloudflare host or foreign origin must be rejected with 403
    const otherTunnelHost = await dispatch(manager, {
      path: "/api/state",
      host: "other-tunnel.trycloudflare.com",
      headers: { "X-Starfire-Token": token }
    });
    expect(otherTunnelHost.status).toBe(403);

    const foreignOrigin = await dispatch(manager, {
      method: "POST",
      path: "/api/refresh",
      host: tunnelHost,
      headers: {
        "X-Starfire-Token": token,
        Origin: "https://evil.trycloudflare.com"
      },
      body: JSON.stringify({ app: "wechatmini" })
    });
    expect(foreignOrigin.status).toBe(403);

    // Refresh via exact tunnel Origin returns updated qrContent for mobile jump button
    const refreshRes = await dispatch(manager, {
      method: "POST",
      path: "/api/refresh",
      host: tunnelHost,
      headers: {
        "Content-Type": "application/json",
        "X-Starfire-Token": token,
        Origin: tunnelOrigin
      },
      body: JSON.stringify({ app: "wechatmini" })
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = JSON.parse(refreshRes.text) as { qrContent?: string; app?: string };
    expect(refreshed.app).toBe("wechatmini");
    expect(refreshed.qrContent).toBe("https://115.com/scan/dg-tun-uid-2");

    // 1) Cancel tears down tunnel
    const cancelRes = await dispatch(manager, {
      method: "POST",
      path: "/api/cancel",
      host: tunnelHost,
      headers: { "X-Starfire-Token": token, Origin: tunnelOrigin }
    });
    expect(cancelRes.status).toBe(200);
    await waitFor(() => stopTunnelMock.mock.calls.length === 1, 1000);

    // 2) TTL expiry tears down tunnel
    const ttlStopMock = vi.fn(async () => {});
    const ttlMgr = new Pan115QrAuthManager({
      secretStore: store,
      sessionTtlMs: 80,
      pollIntervalMs: 500,
      startTunnelImpl: async () => ({
        publicOrigin: "https://ttl-demo-1.app.lhr.life",
        stop: ttlStopMock
      }),
      fetchImpl: async (url: string) => {
        if (url.includes("/token/")) {
          return new Response(JSON.stringify({ state: 1, data: { uid: "ttl1", time: 1, sign: "s1" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
      }
    });
    activeManagers.push(ttlMgr);
    await ttlMgr.startSession({ remoteAccess: "tunnel" });
    await waitFor(() => ttlStopMock.mock.calls.length === 1, 1000);

    // 3) Completion (post-success linger) tears down tunnel
    const doneStopMock = vi.fn(async () => {});
    const doneMgr = new Pan115QrAuthManager({
      secretStore: store,
      sessionTtlMs: 5000,
      postSuccessLingerMs: 70,
      pollIntervalMs: 15,
      startTunnelImpl: async () => ({
        publicOrigin: "https://done-demo-1.app.lhr.life",
        stop: doneStopMock
      }),
      fetchImpl: async (url: string) => {
        if (url.includes("/token/")) {
          return new Response(JSON.stringify({ state: 1, data: { uid: "done1", time: 1, sign: "s1" } }), { status: 200 });
        }
        if (url.includes("/get/status/")) {
          return new Response(JSON.stringify({ state: 1, data: { status: 2 } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            state: 1,
            data: {
              user_name: "Bob",
              cookie: { UID: "222_A1_999", CID: "cidsecret1234567890", SEID: "seidsecret1234567890" }
            }
          }),
          { status: 200 }
        );
      }
    });
    activeManagers.push(doneMgr);
    await doneMgr.startSession({ remoteAccess: "tunnel" });
    await waitFor(() => doneStopMock.mock.calls.length === 1, 1000);
    expect(doneMgr.getStatus().status).toBe("authorized");

    // 4) Invalid tunnel origin stops leaked handle cleanly
    const badHandleStop = vi.fn(async () => {});
    const badOriginMgr = new Pan115QrAuthManager({
      secretStore: store,
      startTunnelImpl: async () => ({
        publicOrigin: "https://api.trycloudflare.com",
        stop: badHandleStop
      }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ state: 1, data: { uid: "bad1", time: 1, sign: "s1" } }), { status: 200 })
    });
    activeManagers.push(badOriginMgr);
    await expect(badOriginMgr.startSession({ remoteAccess: "tunnel" })).rejects.toThrow(
      /Refusing unexpected tunnel origin/
    );
    expect(badHandleStop).toHaveBeenCalledTimes(1);
    expect(badOriginMgr.getStatus().active).toBe(false);
  });

  it("handles JSON null body on /api/refresh, prevents cancel-during-refresh state corruption, and serializes overlapping startSession calls", async () => {
    const store = new MemorySecretStore();
    let releaseSlowRefresh!: () => void;
    const slowRefreshGate = new Promise<void>((resolve) => {
      releaseSlowRefresh = resolve;
    });
    let tokenCalls = 0;

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/token/")) {
        tokenCalls += 1;
        if (tokenCalls === 3) {
          await slowRefreshGate;
        }
        return new Response(
          JSON.stringify({
            state: 1,
            data: { uid: `uid-${tokenCalls}`, time: 100 + tokenCalls, sign: `sig-${tokenCalls}` }
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
    });

    const manager = new Pan115QrAuthManager({
      secretStore: store,
      fetchImpl: fetchMock,
      pollIntervalMs: 200,
      cancelCloseDelayMs: 5,
      openBrowserImpl: async () => false
    });
    activeManagers.push(manager);

    // Overlapping startSession calls must serialize cleanly leaving only one active session
    const [s1, s2] = await Promise.all([
      manager.startSession({ openBrowser: false }),
      manager.startSession({ openBrowser: false })
    ]);
    expect(s1.loginUrl).toBeDefined();
    expect(s2.loginUrl).toBeDefined();
    expect(manager.getStatus().loginUrl).toBe(s2.loginUrl);

    const parsedUrl = new URL(s2.loginUrl!);
    const token = parsedUrl.searchParams.get("s")!;
    const host = parsedUrl.host;

    // Start a refresh with JSON "null" body (must not throw TypeError) that blocks on slowRefreshGate
    const refreshPromise = dispatch(manager, {
      method: "POST",
      path: "/api/refresh",
      host,
      headers: { "Content-Type": "application/json", "X-Starfire-Token": token },
      body: "null"
    });

    // Wait briefly so /api/refresh enters requestQrToken, then cancel the session
    await new Promise((r) => setTimeout(r, 20));
    const cancelRes = await dispatch(manager, {
      method: "POST",
      path: "/api/cancel",
      host,
      headers: { "X-Starfire-Token": token }
    });
    expect(cancelRes.status).toBe(200);

    // Now let the slow refresh resolve -> must return 410 and NOT revert status back to waiting!
    releaseSlowRefresh();
    const slowRefreshRes = await refreshPromise;
    expect(slowRefreshRes.status).toBe(410);
    expect(manager.getStatus().active).toBe(false);
    expect(manager.getStatus().status).toBe("canceled");
  });

  it("auto-shuts down on TTL expiry and post-success linger timer", async () => {
    const store = new MemorySecretStore();

    // 1) TTL auto-shutdown
    const ttlMgr = new Pan115QrAuthManager({
      secretStore: store,
      sessionTtlMs: 80,
      pollIntervalMs: 500,
      fetchImpl: async (url: string) => {
        if (url.includes("/token/")) {
          return new Response(
            JSON.stringify({ state: 1, data: { uid: "ttl-u1", time: 1, sign: "s1" } }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ state: 1, data: { status: 0 } }), { status: 200 });
      },
      openBrowserImpl: async () => false
    });
    activeManagers.push(ttlMgr);

    await ttlMgr.startSession({ openBrowser: false });
    expect(ttlMgr.getStatus().active).toBe(true);
    await waitFor(() => !ttlMgr.getStatus().active, 1000);
    expect(ttlMgr.getStatus().status).toBe("expired");

    // 2) Post-success linger auto-shutdown
    const lingerMgr = new Pan115QrAuthManager({
      secretStore: store,
      sessionTtlMs: 5000,
      postSuccessLingerMs: 80,
      pollIntervalMs: 15,
      fetchImpl: async (url: string) => {
        if (url.includes("/token/")) {
          return new Response(
            JSON.stringify({ state: 1, data: { uid: "ok-u1", time: 1, sign: "s1" } }),
            { status: 200 }
          );
        }
        if (url.includes("/get/status/")) {
          return new Response(JSON.stringify({ state: 1, data: { status: 2 } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            state: 1,
            data: {
              user_name: "Alice",
              cookie: {
                UID: "111_A1_999",
                CID: "cidsecret1234567890",
                SEID: "seidsecret1234567890"
              }
            }
          }),
          { status: 200 }
        );
      },
      openBrowserImpl: async () => false
    });
    activeManagers.push(lingerMgr);

    await lingerMgr.startSession({ openBrowser: false });
    await waitFor(() => lingerMgr.getStatus().status === "authorized", 1000);
    await waitFor(() => !lingerMgr.getStatus().active, 1000);
    expect(lingerMgr.getStatus().status).toBe("authorized");
    expect(lingerMgr.getStatus().savedKeys).toEqual(["PAN115_COOKIE"]);
  });
});
