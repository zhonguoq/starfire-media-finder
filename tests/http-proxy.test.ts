import { EventEmitter } from "node:events";
import type http from "node:http";
import type https from "node:https";
import { PassThrough } from "node:stream";
import type tls from "node:tls";
import { describe, expect, it, vi } from "vitest";
import {
  collectIncomingMessage,
  createProxyAwareFetch,
  formatNetworkError,
  performProxiedRequest,
  resolveProxyUrl,
  safeDecodeURIComponent,
  shouldBypassProxy
} from "../src/utils/http.js";

class FakeClientRequest extends EventEmitter {
  public written: Buffer[] = [];
  public destroyed = false;
  public ended = false;
  public destroyError?: Error;

  write(chunk: Buffer | string) {
    this.written.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return true;
  }

  end() {
    this.ended = true;
    return this;
  }

  destroy(err?: Error) {
    this.destroyed = true;
    this.destroyError = err;
    return this;
  }
}

class FakeSocket extends PassThrough {
  public unshifted: Buffer[] = [];
  public timeoutMs?: number;

  override unshift(chunk: Buffer) {
    this.unshifted.push(chunk);
    super.unshift(chunk);
  }

  setTimeout(ms: number) {
    this.timeoutMs = ms;
    return this;
  }
}

describe("REQ-01 & REQ-06: Proxy-aware HTTP fetch, CONNECT tunnel & error redaction", () => {
  it("bypasses proxy for loopback, IPv6/domain NO_PROXY, non-HTTP(S) schemes, and cloud metadata proxies", () => {
    expect(shouldBypassProxy("127.0.0.1")).toBe(true);
    expect(shouldBypassProxy("localhost")).toBe(true);
    expect(shouldBypassProxy("::1")).toBe(true);
    expect(shouldBypassProxy("api.bgm.tv", "example.com,.bgm.tv")).toBe(true);
    expect(shouldBypassProxy("api.bgm.tv", "example.com")).toBe(false);
    expect(shouldBypassProxy("fd00::1", "[fd00::1]:8080,example.com")).toBe(true);

    const env = {
      HTTPS_PROXY: "http://127.0.0.1:10808",
      HTTP_PROXY: "http://127.0.0.1:10808",
      NO_PROXY: "internal.local"
    };
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", env)).toBe("http://127.0.0.1:10808/");
    expect(resolveProxyUrl("http://127.0.0.1:8888/api/search", env)).toBeUndefined();
    expect(resolveProxyUrl("https://api.internal.local/test", env)).toBeUndefined();
    expect(resolveProxyUrl("ftp://files.example.com/a.bin", env)).toBeUndefined();
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "socks5://127.0.0.1:10808" })).toBeUndefined();
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "http://169.254.169.254" })).toBeUndefined();
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "http://metadata.google.internal" })).toBeUndefined();
    // M2: IPv4-mapped IPv6, trailing dot, and ECS link-local metadata proxies must be blocked
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "http://[::ffff:169.254.169.254]/" })).toBeUndefined();
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "http://metadata.google.internal./" })).toBeUndefined();
    expect(resolveProxyUrl("https://api.bgm.tv/v0/search/subjects", { HTTPS_PROXY: "http://169.254.170.2/" })).toBeUndefined();
  });

  it("M1: collectIncomingMessage enforces streaming byte cap and rejects oversized Content-Length", async () => {
    const oversizedHeaderRes = new PassThrough() as unknown as http.IncomingMessage;
    oversizedHeaderRes.statusCode = 200;
    oversizedHeaderRes.headers = { "content-length": "1024" };
    await expect(collectIncomingMessage(oversizedHeaderRes, 128)).rejects.toThrow(/exceeds limit 128/);

    const oversizedStreamRes = new PassThrough() as unknown as http.IncomingMessage;
    oversizedStreamRes.statusCode = 200;
    oversizedStreamRes.headers = {};
    const promise = collectIncomingMessage(oversizedStreamRes, 64);
    (oversizedStreamRes as unknown as PassThrough).write(Buffer.alloc(40, 0x41));
    (oversizedStreamRes as unknown as PassThrough).write(Buffer.alloc(40, 0x42));
    await expect(promise).rejects.toThrow(/exceeded limit 64/);
  });

  it("handles malformed percent sequences in proxy credentials without throwing URIError", () => {
    expect(safeDecodeURIComponent("p%ss")).toBe("p%ss");
    expect(safeDecodeURIComponent("hello%20world")).toBe("hello world");
  });

  it("executes real performProxiedRequest HTTP forwarding with Proxy-Authorization, case-insensitive Host stripping, and body delivery", async () => {
    let capturedOpts: http.RequestOptions | undefined;
    const fakeReq = new FakeClientRequest();

    const fakeHttpRequest = vi.fn(
      (opts: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
        capturedOpts = opts;
        queueMicrotask(() => {
          const fakeRes = new PassThrough() as unknown as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.statusMessage = "OK";
          fakeRes.headers = { "content-type": "application/json" };
          cb?.(fakeRes);
          (fakeRes as unknown as PassThrough).end(JSON.stringify({ ok: true }));
        });
        return fakeReq as unknown as http.ClientRequest;
      }
    ) as unknown as typeof http.request;

    const res = await performProxiedRequest(
      new URL("http://api.example.com/v1/search?q=1"),
      new URL("http://alice:p%ss@[::1]:10808"),
      {
        method: "POST",
        headers: new Headers({
          host: "spoofed.evil",
          "proxy-authorization": "Basic spoofed",
          "User-Agent": "starfire/1.0"
        }),
        body: '{"a":1}'
      },
      { httpRequest: fakeHttpRequest }
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(capturedOpts?.host).toBe("::1");
    expect(capturedOpts?.port).toBe(10808);
    expect(capturedOpts?.path).toBe("http://api.example.com/v1/search?q=1");
    const hdrs = capturedOpts?.headers as Record<string, string>;
    expect(hdrs.Host).toBe("api.example.com");
    expect(hdrs.host).toBeUndefined();
    expect(hdrs["Proxy-Authorization"]).toBe(`Basic ${Buffer.from("alice:p%ss").toString("base64")}`);
    expect(hdrs["proxy-authorization"]).toBeUndefined();
    expect(Buffer.concat(fakeReq.written).toString("utf8")).toBe('{"a":1}');
  });

  it("executes real performProxiedRequest HTTPS CONNECT tunnel (200 success with head unshift, non-200 failure, and AbortSignal cleanup)", async () => {
    // 1. Successful CONNECT tunnel with head bytes and TLS SNI check
    const connectReq = new FakeClientRequest();
    const innerReq = new FakeClientRequest();
    const rawSocket = new FakeSocket();
    const tlsSocket = new FakeSocket();
    let capturedTlsOpts: tls.ConnectionOptions | undefined;

    const fakeHttpRequest = vi.fn(() => {
      queueMicrotask(() => {
        connectReq.emit("connect", { statusCode: 200 }, rawSocket, Buffer.from("PRE"));
      });
      return connectReq as unknown as http.ClientRequest;
    }) as unknown as typeof http.request;

    const fakeTlsConnect = vi.fn((opts: tls.ConnectionOptions) => {
      capturedTlsOpts = opts;
      return tlsSocket as unknown as tls.TLSSocket;
    }) as unknown as typeof tls.connect;

    const fakeHttpsRequest = vi.fn(
      (_opts: https.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
        queueMicrotask(() => {
          const fakeRes = new PassThrough() as unknown as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.statusMessage = "OK";
          fakeRes.headers = { "content-type": "application/json" };
          cb?.(fakeRes);
          (fakeRes as unknown as PassThrough).end('{"bgm":975}');
        });
        return innerReq as unknown as http.ClientRequest;
      }
    ) as unknown as typeof https.request;

    const okRes = await performProxiedRequest(
      new URL("https://api.bgm.tv/v0/search/subjects?limit=20"),
      new URL("http://127.0.0.1:10808"),
      { method: "POST", body: "{}" },
      { httpRequest: fakeHttpRequest, httpsRequest: fakeHttpsRequest, tlsConnect: fakeTlsConnect }
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ bgm: 975 });
    expect(rawSocket.unshifted[0]?.toString("utf8")).toBe("PRE");
    expect(capturedTlsOpts?.servername).toBe("api.bgm.tv");

    // 2. Non-200 CONNECT (e.g. 407 Proxy Auth Required) rejects and destroys socket
    const failConnectReq = new FakeClientRequest();
    const failSocket = new FakeSocket();
    const failHttpRequest = vi.fn(() => {
      queueMicrotask(() => {
        failConnectReq.emit("connect", { statusCode: 407 }, failSocket, Buffer.alloc(0));
      });
      return failConnectReq as unknown as http.ClientRequest;
    }) as unknown as typeof http.request;

    await expect(
      performProxiedRequest(
        new URL("https://api.bgm.tv/v0/search/subjects"),
        new URL("http://127.0.0.1:10808"),
        {},
        { httpRequest: failHttpRequest }
      )
    ).rejects.toThrow(/failed with status 407/);
    expect(failSocket.destroyed).toBe(true);

    // 3. Pre-aborted and mid-flight AbortSignal cleanly reject and destroy request
    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    await expect(
      performProxiedRequest(
        new URL("https://api.bgm.tv/v0/search/subjects"),
        new URL("http://127.0.0.1:10808"),
        { signal: preAborted.signal }
      )
    ).rejects.toThrow(/already aborted/);

    const midController = new AbortController();
    const hangingReq = new FakeClientRequest();
    const hangingHttpRequest = vi.fn(() => hangingReq as unknown as http.ClientRequest) as unknown as typeof http.request;
    const pending = performProxiedRequest(
      new URL("https://api.bgm.tv/v0/search/subjects"),
      new URL("http://127.0.0.1:10808"),
      { signal: midController.signal },
      { httpRequest: hangingHttpRequest }
    );
    midController.abort(new Error("user cancelled"));
    await expect(pending).rejects.toThrow(/user cancelled/);
    expect(hangingReq.destroyed).toBe(true);
  });

  it("createProxyAwareFetch always bypasses proxy for loopback targets even when HTTP_PROXY is set", async () => {
    const mockNative = vi.fn(async () => new Response("direct-local", { status: 200 }));
    const mockProxy = vi.fn(async () => new Response("via-proxy", { status: 200 }));

    const f = createProxyAwareFetch(
      { HTTPS_PROXY: "http://127.0.0.1:10808", HTTP_PROXY: "http://127.0.0.1:10808" },
      mockNative,
      mockProxy
    );

    expect(await (await f("https://api.bgm.tv/v0/search/subjects")).text()).toBe("via-proxy");
    expect(await (await f("http://127.0.0.1:8888/api/search")).text()).toBe("direct-local");
    expect(mockProxy).toHaveBeenCalledTimes(1);
    expect(mockNative).toHaveBeenCalledTimes(1);
  });

  it("formatNetworkError includes cause and redacts proxy URL credentials, Basic auth, and API keys", () => {
    const err = new Error("proxy connect failed to http://alice:SuperSecretPass@proxy.corp:8080", {
      cause: new Error("Header Basic QWxpY2U6U3VwZXJTZWNyZXQ= rejected api_key=tmdb_live_999")
    });
    const formatted = formatNetworkError(err);
    expect(formatted).not.toContain("SuperSecretPass");
    expect(formatted).not.toContain("QWxpY2U6U3VwZXJTZWNyZXQ=");
    expect(formatted).not.toContain("tmdb_live_999");
    expect(formatted).toContain("http://alice:[REDACTED]@proxy.corp:8080");
    expect(formatted).toContain("Basic [REDACTED]");
    expect(formatted).toContain("api_key=[REDACTED]");
  });
});
