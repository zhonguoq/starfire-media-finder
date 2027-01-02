import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  ensurePanSouBinary,
  extractVerifiedArchive,
  fetchVerifiedGithubResource,
  ManagedPanSouRunner,
  parseChecksumsTxt,
  resolvePanSouPlatformAsset
} from "../src/search/managed-pansou.js";
import { createMediaFinderServer } from "../src/server.js";
import { MemorySecretStore } from "../src/security/keychain.js";

function writeMockPanSouBinary(dir: string, options: { failWith?: string; slowMs?: number; dumpEnvPath?: string } = {}): string {
  const binPath = join(dir, options.failWith ? "mock-pansou-crash.mjs" : "mock-pansou.mjs");
  const script = `#!${process.execPath}
import { writeFileSync } from "node:fs";
import http from "node:http";

${options.failWith ? `process.stderr.write(${JSON.stringify(options.failWith + "\n")}); process.exit(1);` : ""}
${options.dumpEnvPath ? `writeFileSync(${JSON.stringify(options.dumpEnvPath)}, JSON.stringify(process.env), "utf8");` : ""}

const port = Number(process.env.PORT || 18888);
const srv = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", pid: process.pid, host: process.env.HOST, hasProxy: Boolean(process.env.PROXY) }));
    return;
  }
  if (req.url === "/api/search" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const kw = parsed.kw || "";
      const respond = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 0,
          data: {
            merged_by_type: {
              "115": [
                {
                  url: "https://115.com/s/swmanaged01?password=wxyz",
                  note: kw + " 2160p 4K 双语",
                  source: "mock-tg",
                  datetime: "2026-12-26"
                }
              ],
              "baidu": [
                {
                  url: "https://pan.baidu.com/s/1ManagedBaidu?pwd=8888",
                  note: kw + " 1080p 简中",
                  source: "mock-plugin"
                }
              ]
            }
          }
        }));
      };
      ${options.slowMs ? `setTimeout(respond, ${options.slowMs});` : "respond();"}
    });
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  srv.close(() => process.exit(0));
});
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

function makeTarGz(binaryName: string, content: string, extraEntry?: string): Buffer {
  const work = mkdtempSync(join(tmpdir(), "pansou-tar-build-"));
  try {
    writeFileSync(join(work, binaryName), content, "utf8");
    const entries = [binaryName];
    if (extraEntry) {
      if (extraEntry.includes("/")) {
        const subDir = join(work, extraEntry.split("/")[0]!);
        execFileSync("mkdir", ["-p", subDir]);
      }
      writeFileSync(join(work, extraEntry), "evil", "utf8");
      entries.push(extraEntry);
    }
    const tarPath = join(work, "out.tar.gz");
    execFileSync("tar", ["-C", work, "-czf", tarPath, ...entries]);
    return readFileSync(tarPath);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

describe("REQ-20: Built-in On-Demand PanSou CLI & Multi-Platform Provisioning", () => {
  it("resolves all supported platforms and rejects unsupported arch/os", () => {
    expect(resolvePanSouPlatformAsset("darwin", "arm64").assetName).toBe("pansou-darwin-arm64.tar.gz");
    expect(resolvePanSouPlatformAsset("darwin", "x64").assetName).toBe("pansou-darwin-x64.tar.gz");
    expect(resolvePanSouPlatformAsset("linux", "x64").assetName).toBe("pansou-linux-x64.tar.gz");
    expect(resolvePanSouPlatformAsset("linux", "arm64").assetName).toBe("pansou-linux-arm64.tar.gz");
    expect(resolvePanSouPlatformAsset("win32", "x64").assetName).toBe("pansou-win32-x64.zip");
    expect(() => resolvePanSouPlatformAsset("freebsd", "x64")).toThrow(/Unsupported platform/);
  });

  it("blocks non-HTTPS URLs, unallowlisted redirect targets, and oversized downloads", async () => {
    await expect(
      fetchVerifiedGithubResource("http://github.com/zhonguoq/starfire-media-finder/releases/download/t/manifest.json")
    ).rejects.toThrow(/non-HTTPS/);

    await expect(
      fetchVerifiedGithubResource(
        "https://github.com/zhonguoq/starfire-media-finder/releases/download/t/manifest.json",
        {
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://evil.example.com/payload.tar.gz" }
            })
        }
      )
    ).rejects.toThrow(/SSRF Guard/);

    await expect(
      fetchVerifiedGithubResource(
        "https://github.com/zhonguoq/starfire-media-finder/releases/download/t/archive.tar.gz",
        {
          maxBytes: 16,
          fetchImpl: async () => new Response(Buffer.alloc(32, 0x41), { status: 200 })
        }
      )
    ).rejects.toThrow(/exceeded limit/);
  });

  it("verifies SHA-256 against both manifest.json and checksums.txt, rejects tampered archives and TarSlip entries, and deduplicates concurrent downloads", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pansou-dl-test-"));
    try {
      const archiveBytes = makeTarGz("pansou", "#!/bin/sh\necho ok\n");
      const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
      const manifest = {
        schemaVersion: 1,
        tag: "pansou-bin-latest",
        upstreamCommit: "abc1234",
        assets: {
          "darwin-arm64": { filename: "pansou-darwin-arm64.tar.gz", sha256, size: archiveBytes.byteLength }
        }
      };
      const checksums = `${sha256}  pansou-darwin-arm64.tar.gz\n`;

      // 1. Tampered archive fails SHA-256 check and leaves no binary installed
      await expect(
        ensurePanSouBinary({
          dataDir,
          platform: "darwin",
          arch: "arm64",
          fetchImpl: async (url) => {
            if (url.endsWith("manifest.json")) return new Response(JSON.stringify(manifest), { status: 200 });
            if (url.endsWith("checksums.txt")) return new Response(checksums, { status: 200 });
            return new Response(Buffer.from("corrupted-bytes"), { status: 200 });
          }
        })
      ).rejects.toThrow(/SHA-256 mismatch/);
      expect(existsSync(join(dataDir, "bin", "pansou"))).toBe(false);

      // 2. Rejects archive containing extra unexpected file
      const multiTar = makeTarGz("pansou", "ok", "extra.txt");
      const multiTarPath = join(dataDir, "multi.tar.gz");
      writeFileSync(multiTarPath, multiTar);
      expect(() =>
        extractVerifiedArchive(multiTarPath, "tar.gz", "pansou", join(dataDir, "extracted"))
      ).toThrow(/Unexpected archive entry|multiple entries/);

      // 3. Rejects TarSlip traversal entry via synthetic python tarfile
      const traversalTarPath = join(dataDir, "traversal.tar.gz");
      execFileSync("python3", [
        "-c",
        `import io, tarfile
with tarfile.open(${JSON.stringify(traversalTarPath)}, "w:gz") as tf:
    info = tarfile.TarInfo("../evil")
    data = b"boom"
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))`
      ]);
      expect(() =>
        extractVerifiedArchive(traversalTarPath, "tar.gz", "pansou", join(dataDir, "extracted-evil"))
      ).toThrow(/path traversal/);

      // 4. Valid download follows allowed GitHub redirect, verifies SHA-256, installs executable & deduplicates concurrent calls
      let archiveDownloads = 0;
      const mockFetch = async (url: string) => {
        if (url.endsWith("manifest.json")) return new Response(JSON.stringify(manifest), { status: 200 });
        if (url.endsWith("checksums.txt")) return new Response(checksums, { status: 200 });
        if (url.startsWith("https://github.com/") && url.endsWith("pansou-darwin-arm64.tar.gz")) {
          archiveDownloads += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(null, {
            status: 302,
            headers: { location: "https://objects.githubusercontent.com/github-production-release-asset/123" }
          });
        }
        if (url.startsWith("https://objects.githubusercontent.com/")) {
          return new Response(archiveBytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const [r1, r2] = await Promise.all([
        ensurePanSouBinary({ dataDir, platform: "darwin", arch: "arm64", fetchImpl: mockFetch }),
        ensurePanSouBinary({ dataDir, platform: "darwin", arch: "arm64", fetchImpl: mockFetch })
      ]);
      expect(archiveDownloads).toBe(1);
      expect(r1.source).toBe("downloaded");
      expect(r2.source).toBe("downloaded");
      expect(existsSync(r1.binaryPath)).toBe(true);
      expect((statSync(r1.binaryPath).mode & 0o111) !== 0).toBe(true);
      expect(r1.meta?.upstreamCommit).toBe("abc1234");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("isolates secrets from child env, inherits validated proxy, deduplicates concurrent spawns, honors idle TTL & oneshot shutdown, and reports startup crash cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pansou-runner-test-"));
    const dumpEnvPath = join(dir, "child-env.json");
    const mockBin = writeMockPanSouBinary(dir, { dumpEnvPath, slowMs: 120 });

    const origTmdb = process.env.TMDB_API_KEY;
    const origCookie = process.env.PAN115_COOKIE;
    const origBduss = process.env.BAIDU_BDUSS;
    process.env.TMDB_API_KEY = "SUPER_SECRET_TMDB_KEY";
    process.env.PAN115_COOKIE = "UID=1_A_1; CID=SECRET_CID; SEID=SECRET_SEID";
    process.env.BAIDU_BDUSS = "SECRET_BDUSS_VALUE";

    try {
      const cfg = loadConfig({
        STARFIRE_DATA_DIR: dir,
        STARFIRE_PANSOU_BIN: mockBin,
        STARFIRE_PANSOU_IDLE_TTL_MS: "250",
        HTTPS_PROXY: "http://127.0.0.1:7890"
      });
      const runner = new ManagedPanSouRunner({ config: cfg });

      try {
        // Concurrent searches spawn exactly 1 child PID and don't get killed mid-request
        const [itemsA, itemsB] = await Promise.all([runner.search(["沙丘2"]), runner.search(["三体"])]);
        expect(itemsA.length).toBe(2);
        expect(itemsA[0]?.sourceType).toBe("pan115");
        expect(itemsA[0]?.extractCode).toBe("wxyz");
        expect(itemsB.length).toBe(2);

        const stWarm = runner.getStatus();
        expect(stWarm.running).toBe(true);
        const warmPid = stWarm.pid;
        expect(warmPid).toBeTypeOf("number");

        // Secret isolation check on child env
        const childEnv = JSON.parse(readFileSync(dumpEnvPath, "utf8")) as Record<string, string>;
        expect(childEnv.TMDB_API_KEY).toBeUndefined();
        expect(childEnv.PAN115_COOKIE).toBeUndefined();
        expect(childEnv.BAIDU_BDUSS).toBeUndefined();
        expect(childEnv.HOST).toBe("127.0.0.1");
        expect(childEnv.PROXY).toBe("http://127.0.0.1:7890/");
        expect(childEnv.CACHE_ENABLED).toBe("true");
        expect(childEnv.ENABLED_PLUGINS?.length).toBeGreaterThan(20);

        // Wait past idle TTL -> child exits cleanly on its own
        await new Promise((r) => setTimeout(r, 450));
        expect(runner.getStatus().running).toBe(false);

        // Oneshot mode exits immediately after request completes
        const oneshotItems = await runner.search(["流浪地球"], { oneshot: true });
        expect(oneshotItems.length).toBe(2);
        expect(runner.getStatus().running).toBe(false);

        // Startup crash reports redacted stderr cleanly
        const crashBin = writeMockPanSouBinary(dir, {
          failWith: "fatal boom BDUSS=SECRET_CRASH_LEAK_999"
        });
        const crashRunner = new ManagedPanSouRunner({
          config: { ...cfg, pansouBinaryPath: crashBin }
        });
        await expect(crashRunner.search(["test"])).rejects.toThrow(/exited unexpectedly.*REDACTED/);
      } finally {
        await runner.stop();
      }
    } finally {
      if (origTmdb === undefined) delete process.env.TMDB_API_KEY;
      else process.env.TMDB_API_KEY = origTmdb;
      if (origCookie === undefined) delete process.env.PAN115_COOKIE;
      else process.env.PAN115_COOKIE = origCookie;
      if (origBduss === undefined) delete process.env.BAIDU_BDUSS;
      else process.env.BAIDU_BDUSS = origBduss;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires default 'managed' mode inside MCP server and returns real results via pansou-cli.mjs --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pansou-e2e-cli-"));
    const mockBin = writeMockPanSouBinary(dir);
    try {
      // 1. MCP server in default managed mode (PANSOU_BASE_URL unset)
      const cfg = loadConfig({
        STARFIRE_DATA_DIR: dir,
        STARFIRE_PANSOU_BIN: mockBin
      });
      expect(cfg.pansouMode).toBe("managed");

      const { server, managedPanSouRunner } = createMediaFinderServer({
        config: cfg,
        secretStore: new MemorySecretStore({}),
        fetchImpl: async () => new Response("{}", { status: 404 })
      });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "managed-pansou-mcp-test", version: "1.1.0" });
      await Promise.all([server.connect(sT), client.connect(cT)]);
      try {
        const res = await client.callTool({
          name: "search_media_resources",
          arguments: { query: "沙丘2 2024 4K" }
        });
        const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
        expect(text).toContain("沙丘2");
        expect(text).not.toContain("demo-fixture");
        expect(text).toContain("swmanaged01");

        const statusRes = await client.callTool({ name: "check_adapter_status", arguments: {} });
        const statusJson = JSON.parse((statusRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
        expect(statusJson.providers.pansouMode).toBe("managed");
        expect(statusJson.providers.usingDemoMode).toBe(false);
        expect(statusJson.providers.managedPanSou.running).toBe(true);
      } finally {
        await managedPanSouRunner.stop();
        await client.close();
        await server.close();
      }

      // 2. Standalone bundled CLI (npm run verify runs build before test)
      const cliScript = resolve(process.cwd(), "plugins/starfire-media-finder/scripts/pansou-cli.mjs");
      expect(existsSync(cliScript), "Bundled scripts/pansou-cli.mjs must exist").toBe(true);
      const doctorOut = JSON.parse(
        execFileSync(process.execPath, [cliScript, "doctor", "--json"], {
          env: { ...process.env, STARFIRE_DATA_DIR: dir, STARFIRE_PANSOU_BIN: mockBin },
          encoding: "utf8"
        })
      ) as { ok: boolean; binarySource: string; health: { status: string } };
      expect(doctorOut.ok).toBe(true);
      expect(doctorOut.binarySource).toBe("custom");
      expect(doctorOut.health.status).toBe("ok");

      const searchOut = JSON.parse(
        execFileSync(process.execPath, [cliScript, "search", "沙丘2", "--json"], {
          env: { ...process.env, STARFIRE_DATA_DIR: dir, STARFIRE_PANSOU_BIN: mockBin },
          encoding: "utf8"
        })
      ) as { ok: boolean; total: number; items: Array<{ sourceType: string; extractCode?: string }> };
      expect(searchOut.ok).toBe(true);
      expect(searchOut.total).toBe(2);
      expect(searchOut.items[0]?.sourceType).toBe("pan115");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Cycle 11 regressions: M3 traversal/flag validation, M4 mutex isolation, M5 stop-during-ensureBinary & doctor/search safety, L2/L3/L4 hardening", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pansou-c11-reg-"));
    try {
      // M3: releaseTag / releaseRepo traversal rejected before fetch
      await expect(
        ensurePanSouBinary({ dataDir: dir, releaseTag: "../../evil", platform: "darwin", arch: "arm64" })
      ).rejects.toThrow(/Invalid PanSou releaseTag/);
      await expect(
        ensurePanSouBinary({ dataDir: dir, releaseRepo: "../evil", platform: "darwin", arch: "arm64" })
      ).rejects.toThrow(/Invalid PanSou releaseRepo/);

      // L2: >5 redirect hops & oversized Content-Length rejected
      let hops = 0;
      await expect(
        fetchVerifiedGithubResource(
          "https://github.com/zhonguoq/starfire-media-finder/releases/download/t/manifest.json",
          {
            maxRedirects: 5,
            fetchImpl: async () => {
              hops += 1;
              return new Response(null, {
                status: 302,
                headers: { location: `https://github.com/zhonguoq/starfire-media-finder/releases/download/t/hop-${hops}` }
              });
            }
          }
        )
      ).rejects.toThrow(/exceeded max redirects/);

      await expect(
        fetchVerifiedGithubResource(
          "https://github.com/zhonguoq/starfire-media-finder/releases/download/t/big.tar.gz",
          {
            maxBytes: 100,
            fetchImpl: async () =>
              new Response("x", { status: 200, headers: { "content-length": "9999" } })
          }
        )
      ).rejects.toThrow(/Content-Length 9999 exceeds limit 100/);

      // L3: symlink entry inside tar.gz rejected
      const symlinkTar = join(dir, "symlink.tar.gz");
      execFileSync("python3", [
        "-c",
        `import tarfile
with tarfile.open(${JSON.stringify(symlinkTar)}, "w:gz") as tf:
    info = tarfile.TarInfo("pansou")
    info.type = tarfile.SYMTYPE
    info.linkname = "/bin/sh"
    tf.addfile(info)`
      ]);
      expect(() =>
        extractVerifiedArchive(symlinkTar, "tar.gz", "pansou", join(dir, "sym-out"))
      ).toThrow(/not a regular file/);

      // L4: duplicate conflicting checksums rejected
      const h1 = "a".repeat(64);
      const h2 = "b".repeat(64);
      expect(() =>
        parseChecksumsTxt(`${h1}  pansou-darwin-arm64.tar.gz\n${h2}  pansou-darwin-arm64.tar.gz\n`)
      ).toThrow(/Conflicting duplicate checksum/);

      // manifest.json vs checksums.txt SHA-256 disagreement rejected
      await expect(
        ensurePanSouBinary({
          dataDir: dir,
          releaseTag: "tag-mismatch",
          platform: "darwin",
          arch: "arm64",
          fetchImpl: async (url) => {
            if (url.endsWith("manifest.json")) {
              return new Response(
                JSON.stringify({
                  schemaVersion: 1,
                  tag: "tag-mismatch",
                  assets: { "darwin-arm64": { filename: "pansou-darwin-arm64.tar.gz", sha256: h1 } }
                }),
                { status: 200 }
              );
            }
            if (url.endsWith("checksums.txt")) {
              return new Response(`${h2}  pansou-darwin-arm64.tar.gz\n`, { status: 200 });
            }
            return new Response("no", { status: 404 });
          }
        })
      ).rejects.toThrow(/SHA-256 mismatch between manifest\.json and checksums\.txt/);

      // M4: concurrent ensurePanSouBinary calls with DIFFERENT releaseTags do NOT share a mutex promise
      const binA = makeTarGz("pansou", "#!/bin/sh\necho tagA\n");
      const binB = makeTarGz("pansou", "#!/bin/sh\necho tagB\n");
      const shaA = createHash("sha256").update(binA).digest("hex");
      const shaB = createHash("sha256").update(binB).digest("hex");
      const tagDir = join(dir, "m4-tags");
      const [resA, resB] = await Promise.all([
        ensurePanSouBinary({
          dataDir: tagDir,
          releaseTag: "tag-a",
          platform: "darwin",
          arch: "arm64",
          fetchImpl: async (url) => {
            await new Promise((r) => setTimeout(r, 25));
            if (url.endsWith("manifest.json")) {
              return new Response(
                JSON.stringify({
                  schemaVersion: 1,
                  tag: "tag-a",
                  assets: { "darwin-arm64": { filename: "pansou-darwin-arm64.tar.gz", sha256: shaA } }
                }),
                { status: 200 }
              );
            }
            if (url.endsWith("checksums.txt")) return new Response(`${shaA}  pansou-darwin-arm64.tar.gz\n`);
            return new Response(binA, { status: 200 });
          }
        }),
        ensurePanSouBinary({
          dataDir: tagDir,
          releaseTag: "tag-b",
          platform: "darwin",
          arch: "arm64",
          fetchImpl: async (url) => {
            if (url.endsWith("manifest.json")) {
              return new Response(
                JSON.stringify({
                  schemaVersion: 1,
                  tag: "tag-b",
                  assets: { "darwin-arm64": { filename: "pansou-darwin-arm64.tar.gz", sha256: shaB } }
                }),
                { status: 200 }
              );
            }
            if (url.endsWith("checksums.txt")) return new Response(`${shaB}  pansou-darwin-arm64.tar.gz\n`);
            return new Response(binB, { status: 200 });
          }
        })
      ]);
      expect(resA.meta?.tag).toBe("tag-a");
      expect(resB.meta?.tag).toBe("tag-b");

      // M5: stop() while ensureBinary() is in flight does NOT spawn an orphan child
      const raceDir = join(dir, "m5-stop");
      const hostAsset = resolvePanSouPlatformAsset(process.platform, process.arch);
      const raceRunner = new ManagedPanSouRunner({
        config: loadConfig({ STARFIRE_DATA_DIR: raceDir, STARFIRE_PANSOU_RELEASE_TAG: "race-tag" }),
        fetchImpl: async (url) => {
          await new Promise((r) => setTimeout(r, 80));
          if (url.endsWith("manifest.json")) {
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                tag: "race-tag",
                assets: { [hostAsset.key]: { filename: hostAsset.assetName, sha256: shaA } }
              }),
              { status: 200 }
            );
          }
          if (url.endsWith("checksums.txt")) return new Response(`${shaA}  ${hostAsset.assetName}\n`);
          return new Response(binA, { status: 200 });
        }
      });
      const startPromise = raceRunner.ensureStarted();
      await new Promise((r) => setTimeout(r, 20));
      await raceRunner.stop();
      await expect(startPromise).rejects.toThrow(/aborted by stop/);
      expect(raceRunner.getStatus().running).toBe(false);

      // M5: doctor() running concurrently with slow search() must NOT kill the active child
      const mockBin = writeMockPanSouBinary(dir, { slowMs: 180 });
      const liveRunner = new ManagedPanSouRunner({
        config: loadConfig({ STARFIRE_DATA_DIR: dir, STARFIRE_PANSOU_BIN: mockBin, STARFIRE_PANSOU_IDLE_TTL_MS: "500" })
      });
      try {
        const searchPromise = liveRunner.search(["三体"]);
        await new Promise((r) => setTimeout(r, 40));
        const docReport = await liveRunner.doctor();
        expect(docReport.ok).toBe(true);
        const searchItems = await searchPromise;
        expect(searchItems.length).toBe(2);
      } finally {
        await liveRunner.stop();
      }

      // L1 + M3: pansou-cli rejects invalid flags and traversal --tag cleanly
      const cliScript = resolve(process.cwd(), "plugins/starfire-media-finder/scripts/pansou-cli.mjs");
      for (const badArgs of [
        ["update", "--tag", "../../evil", "--json"],
        ["search", "沙丘", "--limit", "--json"],
        ["search", "沙丘", "--limit", "0", "--json"]
      ]) {
        let threw = false;
        try {
          execFileSync(process.execPath, [cliScript, ...badArgs], { encoding: "utf8" });
        } catch {
          threw = true;
        }
        expect(threw, `Expected pansou-cli ${badArgs.join(" ")} to exit non-zero`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
