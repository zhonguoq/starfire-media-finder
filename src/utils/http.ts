import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import tls from "node:tls";
import type { FetchLike } from "../metadata/tmdb.js";
import { redactString } from "../security/redactor.js";
import { isCloudMetadataHost } from "../security/ssrf.js";

const DEFAULT_MAX_PROXY_RESPONSE_BYTES = 64 * 1024 * 1024;

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "");
}

function isLoopbackHost(hostname: string): boolean {
  const clean = stripBrackets(hostname).toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1" || clean.endsWith(".localhost");
}

function extractNoProxyHost(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(1, closeIdx) : stripBrackets(trimmed);
  }
  // Bare IPv6 address (contains multiple colons)
  if ((trimmed.match(/:/g)?.length ?? 0) > 1) {
    return trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}

export function shouldBypassProxy(hostname: string, noProxyRaw?: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  if (!noProxyRaw) return false;
  const hostLower = stripBrackets(hostname).toLowerCase();
  const entries = noProxyRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === "*") return true;
    const ruleHost = extractNoProxyHost(entry);
    if (!ruleHost) continue;
    const stripped = ruleHost.startsWith(".") ? ruleHost.slice(1) : ruleHost;
    if (hostLower === stripped || hostLower.endsWith(`.${stripped}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrl(targetUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }

  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (shouldBypassProxy(parsed.hostname, noProxy)) {
    return undefined;
  }

  const rawProxy =
    parsed.protocol === "https:"
      ? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy
      : env.HTTP_PROXY ?? env.http_proxy;

  const trimmed = rawProxy?.trim();
  if (!trimmed) return undefined;

  try {
    const proxyParsed = new URL(trimmed);
    if (proxyParsed.protocol !== "http:" && proxyParsed.protocol !== "https:") {
      return undefined;
    }
    if (isCloudMetadataHost(proxyParsed.hostname)) {
      return undefined;
    }
    return proxyParsed.toString();
  } catch {
    return undefined;
  }
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeHeaders(headersInit?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      if (k !== undefined && v !== undefined) {
        out[k] = v;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

function stripReservedHeaders(headers: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "host" || lower === "proxy-authorization") continue;
    cleaned[k] = v;
  }
  return cleaned;
}

export function collectIncomingMessage(
  res: http.IncomingMessage,
  maxBytes = DEFAULT_MAX_PROXY_RESPONSE_BYTES
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const contentLenRaw = res.headers["content-length"];
    const contentLen = typeof contentLenRaw === "string" ? Number(contentLenRaw) : NaN;
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      res.destroy();
      reject(new Error(`Proxied response Content-Length ${contentLen} exceeds limit ${maxBytes} bytes`));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let failed = false;
    res.on("data", (chunk: Buffer | string) => {
      if (failed) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        failed = true;
        chunks.length = 0;
        res.destroy();
        reject(new Error(`Proxied response exceeded limit ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => {
      if (failed) return;
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const status = res.statusCode ?? 502;
      const body = status === 204 || status === 304 ? null : Buffer.concat(chunks, totalBytes);
      resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers }));
    });
    res.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

export interface ProxyTransportDeps {
  httpRequest: typeof http.request;
  httpsRequest: typeof https.request;
  tlsConnect: typeof tls.connect;
  defaultTimeoutMs: number;
}

const DEFAULT_TRANSPORT_DEPS: ProxyTransportDeps = {
  httpRequest: http.request,
  httpsRequest: https.request,
  tlsConnect: tls.connect,
  defaultTimeoutMs: 15_000
};

export function performProxiedRequest(
  target: URL,
  proxy: URL,
  init: RequestInit = {},
  deps: Partial<ProxyTransportDeps> = {}
): Promise<Response> {
  const transportDeps: ProxyTransportDeps = { ...DEFAULT_TRANSPORT_DEPS, ...deps };
  const method = (init.method ?? "GET").toUpperCase();
  const headers = stripReservedHeaders(normalizeHeaders(init.headers));
  const bodyBuf =
    init.body === undefined || init.body === null
      ? undefined
      : typeof init.body === "string"
        ? Buffer.from(init.body, "utf8")
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : Buffer.from(String(init.body), "utf8");

  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }

  const proxyHeaders: Record<string, string> = {};
  if (proxy.username || proxy.password) {
    const creds = Buffer.from(
      `${safeDecodeURIComponent(proxy.username)}:${safeDecodeURIComponent(proxy.password)}`
    ).toString("base64");
    proxyHeaders["Proxy-Authorization"] = `Basic ${creds}`;
  }

  const cleanProxyHost = stripBrackets(proxy.hostname);
  const cleanTargetHost = stripBrackets(target.hostname);
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const requestProxy = proxy.protocol === "https:" ? transportDeps.httpsRequest : transportDeps.httpRequest;

  return new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }

    let settled = false;
    const cleanups: Array<() => void> = [];
    const destroyables = new Set<{ destroy: (err?: Error) => unknown }>();

    const cleanupAll = (err?: Error) => {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          // Ignore cleanup errors
        }
      }
      if (err) {
        for (const handle of destroyables) {
          try {
            handle.destroy(err);
          } catch {
            // Ignore destroy errors
          }
        }
      }
      destroyables.clear();
    };

    const finish = (err: Error | null, value?: Response) => {
      if (settled) return;
      settled = true;
      cleanupAll(err ?? undefined);
      if (err) reject(err);
      else resolve(value as Response);
    };

    const registerAbort = (onAbort: () => void) => {
      if (!signal) return;
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    };

    if (target.protocol === "http:") {
      const req = requestProxy(
        {
          host: cleanProxyHost,
          port: proxyPort,
          method,
          path: target.toString(),
          timeout: transportDeps.defaultTimeoutMs,
          headers: {
            Host: target.host,
            ...proxyHeaders,
            ...headers
          }
        },
        (res) => {
          collectIncomingMessage(res)
            .then((resp) => finish(null, resp))
            .catch((e: Error) => finish(e));
        }
      );

      destroyables.add(req);
      req.on("timeout", () => finish(new Error(`Proxied HTTP request timed out after ${transportDeps.defaultTimeoutMs}ms`)));
      req.on("error", (e) => finish(e));
      registerAbort(() => finish(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted")));

      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS over HTTP CONNECT tunnel
    const authority = `${target.hostname}:${targetPort}`;
    const connectReq = requestProxy({
      host: cleanProxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      timeout: transportDeps.defaultTimeoutMs,
      headers: {
        Host: authority,
        ...proxyHeaders
      }
    });

    destroyables.add(connectReq);
    connectReq.on("timeout", () =>
      finish(new Error(`HTTP proxy CONNECT to ${authority} timed out after ${transportDeps.defaultTimeoutMs}ms`))
    );
    connectReq.on("error", (e) => finish(e));
    registerAbort(() => finish(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted")));

    connectReq.on("connect", (connectRes, socket, head) => {
      if (settled || signal?.aborted) {
        socket.destroy();
        return;
      }

      destroyables.add(socket);
      socket.on("error", (e) => finish(e));

      if (connectRes.statusCode !== 200) {
        finish(new Error(`HTTP proxy CONNECT to ${authority} failed with status ${connectRes.statusCode}`));
        return;
      }

      if (head && head.length > 0) {
        socket.unshift(head);
      }

      const tlsOptions: tls.ConnectionOptions = {
        socket,
        ...(isIP(cleanTargetHost) === 0 ? { servername: cleanTargetHost } : {})
      };
      const tlsSocket = transportDeps.tlsConnect(tlsOptions);
      destroyables.add(tlsSocket);
      tlsSocket.setTimeout(transportDeps.defaultTimeoutMs, () => {
        finish(new Error(`TLS handshake/request over proxy to ${authority} timed out`));
      });
      tlsSocket.on("error", (e) => finish(e));

      const req = transportDeps.httpsRequest(
        {
          host: cleanTargetHost,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          timeout: transportDeps.defaultTimeoutMs,
          headers: {
            Host: target.host,
            ...headers
          },
          createConnection: () => tlsSocket
        },
        (res) => {
          collectIncomingMessage(res)
            .then((resp) => finish(null, resp))
            .catch((e: Error) => finish(e));
        }
      );

      destroyables.add(req);
      req.on("timeout", () =>
        finish(new Error(`Proxied HTTPS request to ${authority} timed out after ${transportDeps.defaultTimeoutMs}ms`))
      );
      req.on("error", (e) => finish(e));

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });

    connectReq.end();
  });
}

export type ProxyRequestFn = (target: URL, proxy: URL, init?: RequestInit) => Promise<Response>;

/**
 * Returns a FetchLike function that respects HTTP_PROXY / HTTPS_PROXY / NO_PROXY
 * across Node 20–25 while always bypassing proxy for loopback targets (e.g. local PanSou).
 */
export function createProxyAwareFetch(
  env: NodeJS.ProcessEnv = process.env,
  fallbackFetch: FetchLike = fetch,
  proxyRequest: ProxyRequestFn = performProxiedRequest
): FetchLike {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const proxyStr = resolveProxyUrl(input, env);
    if (!proxyStr) {
      return fallbackFetch(input, init);
    }
    return proxyRequest(new URL(input), new URL(proxyStr), init);
  };
}

export function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return redactString(String(err));
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
    return redactString(`${err.message} (${cause.message})`);
  }
  return redactString(err.message);
}
