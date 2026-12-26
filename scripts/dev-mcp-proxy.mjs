#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Zero-Restart Hot-Reloading Stdio MCP Proxy for Developer Mode (REQ-10).
 *
 * Keeps a single persistent stdio JSON-RPC connection open with `agy` CLI while
 * transparently hot-swapping the underlying MCP server worker process whenever
 * the target bundle file (or its symlink target) changes on disk.
 *
 * Protocol guarantees:
 * - Caches the client's `initialize` params and replays `initialize` +
 *   `notifications/initialized` to every freshly spawned worker before forwarding
 *   queued requests.
 * - Watches the real target file, symlink path, and build status JSON to proactively
 *   emit `notifications/tools/list_changed` and `notifications/resources/list_changed`.
 * - Surfaces build errors (from `STARFIRE_DEV_STATUS_FILE`) on `tools/call` and
 *   other MCP requests (e.g. `resources/read`, `tools/list`) without terminating
 *   the proxy, and recovers cleanly from worker startup/runtime crashes.
 */

function parseCliArgs(argv) {
  let targetScript = process.env.STARFIRE_DEV_TARGET || "";
  let statusFile = process.env.STARFIRE_DEV_STATUS_FILE || "";
  let watchDebounceMs = Number(process.env.STARFIRE_DEV_DEBOUNCE_MS || 80);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      targetScript = argv[++i];
    } else if (arg === "--status-file" && argv[i + 1]) {
      statusFile = argv[++i];
    } else if (arg === "--debounce-ms" && argv[i + 1]) {
      watchDebounceMs = Number(argv[++i]);
    }
  }

  if (!targetScript) {
    throw new Error("dev-mcp-proxy requires --target <path-to-mcp-server.mjs> or STARFIRE_DEV_TARGET");
  }

  return {
    targetScript: resolve(targetScript),
    statusFile: statusFile ? resolve(statusFile) : "",
    watchDebounceMs: Number.isFinite(watchDebounceMs) && watchDebounceMs >= 0 ? watchDebounceMs : 80
  };
}

function tryRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function readBuildStatus(statusFile) {
  if (!statusFile || !existsSync(statusFile)) {
    return { ok: true, error: "", buildId: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(statusFile, "utf8"));
    return {
      ok: parsed.ok !== false,
      error: typeof parsed.error === "string" ? parsed.error : "",
      buildId: typeof parsed.buildId === "number" ? parsed.buildId : 0
    };
  } catch {
    return { ok: true, error: "", buildId: 0 };
  }
}

function getFileStamp(filePath, statusFile) {
  try {
    const st = statSync(filePath);
    const { buildId } = readBuildStatus(statusFile);
    return `${st.ino}:${st.mtimeMs}:${st.size}:${buildId}`;
  } catch {
    return "";
  }
}

function writeClientMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

class HotReloadMcpProxy {
  constructor(options) {
    this.targetScript = options.targetScript;
    this.statusFile = options.statusFile;
    this.watchDebounceMs = options.watchDebounceMs;

    this.worker = null;
    this.workerStamp = "";
    this.workerReady = false;
    this.workerStderr = [];
    this.pendingWorkerResponses = new Map();
    this.internalReqSeq = 1;

    this.clientInitParams = null;
    this.clientInitialized = false;
    this.requestQueue = Promise.resolve();
    this.watchers = [];
    this.reloadTimer = null;
    this.closing = false;
  }

  start() {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        return;
      }
      this.enqueueClientMessage(msg);
    });

    rl.on("close", () => {
      void this.shutdown();
    });

    this.setupWatchers();
  }

  setupWatchers() {
    const dirMap = new Map();
    const registerWatchPath = (filePath) => {
      if (!filePath) return;
      const dir = dirname(filePath);
      const name = basename(filePath);
      if (!dirMap.has(dir)) {
        dirMap.set(dir, new Set());
      }
      dirMap.get(dir).add(name);
    };

    registerWatchPath(this.targetScript);
    registerWatchPath(tryRealpath(this.targetScript));
    if (this.statusFile) {
      registerWatchPath(this.statusFile);
      registerWatchPath(tryRealpath(this.statusFile));
    }

    const scheduleReloadCheck = () => {
      if (this.closing) return;
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = null;
        this.enqueueReloadCheck();
      }, this.watchDebounceMs);
    };

    for (const [dir, watchedNames] of dirMap.entries()) {
      try {
        const w = watch(dir, (_eventType, filename) => {
          if (!filename || watchedNames.has(String(filename))) {
            scheduleReloadCheck();
          }
        });
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {
        // Directory watch optional; per-request stamp check still guarantees freshness
      }
    }
  }

  enqueueReloadCheck() {
    this.requestQueue = this.requestQueue
      .then(async () => {
        if (this.closing || !this.clientInitialized || !this.clientInitParams) return;
        const buildStatus = readBuildStatus(this.statusFile);
        if (!buildStatus.ok) return;
        const currentStamp = getFileStamp(this.targetScript, this.statusFile);
        if (!currentStamp || currentStamp === this.workerStamp) return;

        try {
          await this.restartWorker(currentStamp);
          writeClientMessage({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          writeClientMessage({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
        } catch (err) {
          process.stderr.write(`[starfire-dev-proxy] Background reload failed: ${err.message}\n`);
        }
      })
      .catch(() => {});
  }

  enqueueClientMessage(msg) {
    this.requestQueue = this.requestQueue
      .then(() => this.handleClientMessage(msg))
      .catch((err) => {
        if (msg && msg.id !== undefined && msg.method !== undefined) {
          if (msg.method === "tools/call") {
            writeClientMessage({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `[starfire-dev-proxy] Worker error (fix code and retry; no CLI restart needed): ${err.message}`
                  }
                ]
              }
            });
          } else {
            writeClientMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: `[starfire-dev-proxy] ${err.message}` }
            });
          }
        }
      });
  }

  async handleClientMessage(msg) {
    if (this.closing) return;

    // Pass through client-to-server JSON-RPC responses directly without rewriting id
    if (msg.method === undefined && msg.id !== undefined) {
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    // Track MCP initialize handshake so we can replay it to freshly spawned workers
    if (msg.method === "initialize") {
      this.clientInitParams = msg.params ?? {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "starfire-dev-proxy", version: "1.0.0" }
      };
      await this.ensureFreshWorker({ skipReplayInit: true });
      const initResult = await this.sendToWorkerAndWait(
        {
          jsonrpc: "2.0",
          id: this.nextInternalId(),
          method: "initialize",
          params: this.clientInitParams
        },
        15_000
      );
      this.workerReady = !initResult.error;
      writeClientMessage({
        jsonrpc: "2.0",
        id: msg.id,
        ...(initResult.error ? { error: initResult.error } : { result: initResult.result })
      });
      return;
    }

    if (msg.method === "notifications/initialized") {
      this.clientInitialized = true;
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    // Check dev build status before handling non-ping requests so compile errors surface cleanly
    const buildStatus = readBuildStatus(this.statusFile);
    if (!buildStatus.ok && msg.id !== undefined && msg.method !== "ping") {
      const errDetail = buildStatus.error || "Unknown esbuild compilation error";
      if (msg.method === "tools/call") {
        writeClientMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `[starfire-dev] Incremental build failed — fix the error below and retry (no CLI restart needed):\n\n` +
                  errDetail
              }
            ]
          }
        });
        return;
      }

      writeClientMessage({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: `[starfire-dev] Incremental build failed (no CLI restart needed): ${errDetail}`
        }
      });
      return;
    }

    // Ensure worker reflects latest file on disk before forwarding request
    const reloaded = await this.ensureFreshWorker({ skipReplayInit: false });
    if (reloaded && this.clientInitialized) {
      writeClientMessage({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      writeClientMessage({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
    }

    // Notifications (no id) are forwarded fire-and-forget
    if (msg.id === undefined) {
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    const internalId = this.nextInternalId();
    const workerResp = await this.sendToWorkerAndWait({
      ...msg,
      id: internalId
    });

    writeClientMessage({
      jsonrpc: "2.0",
      id: msg.id,
      ...(workerResp.error ? { error: workerResp.error } : { result: workerResp.result })
    });
  }

  nextInternalId() {
    const id = `__proxy_${this.internalReqSeq}`;
    this.internalReqSeq += 1;
    return id;
  }

  async ensureFreshWorker({ skipReplayInit }) {
    const currentStamp = getFileStamp(this.targetScript, this.statusFile);
    if (!currentStamp) {
      throw new Error(`Target MCP script not found at ${this.targetScript}. Is \`npm run dev\` running?`);
    }

    const needsRestart =
      !this.worker || this.worker.exitCode !== null || this.worker.killed || currentStamp !== this.workerStamp;

    if (!needsRestart) {
      return false;
    }

    const hadPreviousWorker = Boolean(this.workerStamp);
    await this.restartWorker(currentStamp, { skipReplayInit });
    return hadPreviousWorker;
  }

  async restartWorker(newStamp, { skipReplayInit = false } = {}) {
    await this.killWorker();

    this.workerStderr = [];
    this.workerReady = false;

    const child = spawn(process.execPath, [this.targetScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env
    });

    this.worker = child;
    this.workerStamp = newStamp;

    // Prevent unhandled 'error' events (e.g., EPIPE or spawn ENOENT) from crashing the persistent proxy
    child.stdin.on("error", () => {});

    const rejectActivePending = (errMsg) => {
      if (this.worker !== child) return;
      this.worker = null;
      this.workerReady = false;
      for (const [id, pending] of this.pendingWorkerResponses.entries()) {
        this.pendingWorkerResponses.delete(id);
        pending.reject(new Error(errMsg));
      }
    };

    child.on("error", (err) => {
      rejectActivePending(`MCP worker process error: ${err.message}`);
    });

    const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on("line", (line) => {
      if (this.worker !== child) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id !== undefined && this.pendingWorkerResponses.has(msg.id)) {
        const { resolve: res } = this.pendingWorkerResponses.get(msg.id);
        this.pendingWorkerResponses.delete(msg.id);
        res(msg);
      } else if (msg.id === undefined && msg.method && this.workerReady) {
        writeClientMessage(msg);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (this.worker === child) {
        this.workerStderr.push(text);
        if (this.workerStderr.length > 20) this.workerStderr.shift();
      }
      process.stderr.write(text);
    });

    child.on("exit", (code, signal) => {
      if (this.worker !== child) return;
      const errDetail = this.workerStderr.join("").trim();
      const errMsg = `MCP worker exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${errDetail ? `: ${errDetail}` : ""}`;
      rejectActivePending(errMsg);
    });

    if (!skipReplayInit && this.clientInitParams) {
      const initResp = await this.sendToWorkerAndWait(
        {
          jsonrpc: "2.0",
          id: this.nextInternalId(),
          method: "initialize",
          params: this.clientInitParams
        },
        15_000
      );
      if (initResp.error) {
        throw new Error(`Worker re-initialize failed: ${initResp.error.message}`);
      }
      if (this.clientInitialized && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      this.workerReady = true;
    }
  }

  sendToWorkerAndWait(payload, timeoutMs = 60_000) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = this.worker;
      if (!child || !child.stdin.writable) {
        rejectPromise(new Error("MCP worker is not running"));
        return;
      }

      const timer = setTimeout(() => {
        if (this.pendingWorkerResponses.has(payload.id)) {
          this.pendingWorkerResponses.delete(payload.id);
          rejectPromise(new Error(`Timed out waiting for MCP worker response to ${payload.method}`));
        }
      }, timeoutMs);

      this.pendingWorkerResponses.set(payload.id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        }
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async killWorker() {
    const child = this.worker;
    if (!child) return;
    this.worker = null;
    this.workerReady = false;

    for (const [id, pending] of this.pendingWorkerResponses.entries()) {
      this.pendingWorkerResponses.delete(id);
      pending.reject(new Error("MCP worker restarted for hot reload"));
    }

    if (child.exitCode !== null || child.killed) return;

    await new Promise((done) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
        done();
      }, 1500);

      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });

      try {
        child.stdin.end();
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });
  }

  async shutdown() {
    if (this.closing) return;
    this.closing = true;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    await this.killWorker();
    process.exit(0);
  }
}

export function startProxyFromCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const proxy = new HotReloadMcpProxy(options);
  process.on("SIGINT", () => void proxy.shutdown());
  process.on("SIGTERM", () => void proxy.shutdown());
  proxy.start();
  return proxy;
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  startProxyFromCli();
}
