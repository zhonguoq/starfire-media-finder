import { describe, expect, it, vi } from "vitest";
import {
  BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER,
  BaiduNetdiskAdapter,
  splitBaiduTransferBatches
} from "../src/adapters/baidu.js";
import { MemorySecretStore } from "../src/security/keychain.js";

describe("REQ-04: Baidu Netdisk Share Transfer, 500-file Batching & Captcha Degradation", () => {
  it("splits >500 files into deterministic 500-item batches and executes them sequentially", async () => {
    const files = Array.from({ length: 1250 }, (_, idx) => ({
      fsId: `fs_${idx + 1}`,
      filename: `episode_${idx + 1}.mkv`,
      sizeBytes: 500 * 1024 ** 2
    }));

    const batches = splitBaiduTransferBatches(
      files.map((f) => f.fsId),
      BAIDU_NON_VIP_MAX_FILES_PER_TRANSFER
    );
    expect(batches).toHaveLength(3);
    expect(batches.map((b) => b.count)).toEqual([500, 500, 250]);

    const store = new MemorySecretStore({
      BAIDU_BDUSS: "fake-bduss-cookie",
      BAIDU_STOKEN: "fake-stoken-cookie"
    });

    const transferBatchCounts: number[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/gettemplatevariable")) {
        return new Response(JSON.stringify({ errno: 0, result: { bdstoken: "dyn_token_123456" } }), {
          status: 200
        });
      }
      if (url.includes("/share/transfer")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const fsList = JSON.parse(params.get("fsidlist") ?? "[]") as string[];
        transferBatchCounts.push(fsList.length);
        return new Response(JSON.stringify({ errno: 0 }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const adapter = new BaiduNetdiskAdapter({ secretStore: store, fetchImpl: fetchMock });
    const res = await adapter.transferShare({
      shareUrl: "https://pan.baidu.com/s/1LargeCollection",
      extractCode: "ab12",
      targetPath: "/Movies/Test",
      files,
      isVip: false
    });

    expect(res.ok).toBe(true);
    expect(res.degraded).toBe(false);
    expect(res.batchesExecuted).toBe(3);
    expect(res.totalFilesTransferred).toBe(1250);
    expect(transferBatchCounts).toEqual([500, 500, 250]);
    expect(res.warnings.join(" ")).toContain("超过非会员单次 500 项限制");
  });

  it("immediately degrades without retries on captcha/risk control and returns copyable fallback card", async () => {
    const store = new MemorySecretStore({
      BAIDU_BDUSS: "fake-bduss-cookie",
      BAIDU_STOKEN: "fake-stoken-cookie"
    });

    let transferAttempts = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/gettemplatevariable")) {
        return new Response(JSON.stringify({ errno: 0, result: { bdstoken: "dyn_token_999" } }), {
          status: 200
        });
      }
      if (url.includes("/share/transfer")) {
        transferAttempts += 1;
        return new Response(
          JSON.stringify({ errno: -62, vcode_str: "captcha_required", show_msg: "需要验证码" }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const adapter = new BaiduNetdiskAdapter({ secretStore: store, fetchImpl: fetchMock });
    const res = await adapter.transferShare({
      shareUrl: "https://pan.baidu.com/s/1RiskBlocked",
      extractCode: "sf88",
      files: [{ fsId: "1", filename: "big.mkv", sizeBytes: 5 * 1024 ** 3 }],
      isVip: false
    });

    expect(res.ok).toBe(false);
    expect(res.degraded).toBe(true);
    // Must stop immediately after 1 attempt — zero retry storm
    expect(transferAttempts).toBe(1);
    expect(res.warnings.join(" ")).toContain("4GB");
    expect(res.fallbackCard?.shareUrl).toBe("https://pan.baidu.com/s/1RiskBlocked");
    expect(res.fallbackCard?.extractCode).toBe("sf88");
    expect(res.fallbackCard?.copyText).toContain("提取码: sf88");
  });

  it("blocks non-baidu share domains via SSRF allowlist and degrades cleanly", async () => {
    const adapter = new BaiduNetdiskAdapter({
      secretStore: new MemorySecretStore(),
      fetchImpl: async () => {
        throw new Error("should not call fetch");
      }
    });

    const res = await adapter.transferShare({
      shareUrl: "http://169.254.169.254/latest/meta-data",
      extractCode: "1234"
    });

    expect(res.ok).toBe(false);
    expect(res.degraded).toBe(true);
    expect(res.fallbackCard).toBeDefined();
  });

  it("warns on >20GB VIP file limit and degrades immediately on gettemplatevariable HTTP 403/429", async () => {
    const store = new MemorySecretStore({
      BAIDU_BDUSS: "fake-bduss",
      BAIDU_STOKEN: "fake-stoken"
    });

    let calls = 0;
    const adapter = new BaiduNetdiskAdapter({
      secretStore: store,
      fetchImpl: async () => {
        calls += 1;
        return new Response("Forbidden", { status: 403 });
      }
    });

    const res = await adapter.transferShare({
      shareUrl: "https://pan.baidu.com/s/1VipTooBig",
      extractCode: "vip1",
      isVip: true,
      files: [{ fsId: "fs1", filename: "remux.mkv", sizeBytes: 25 * 1024 ** 3 }]
    });

    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.degraded).toBe(true);
    expect(res.warnings.join(" ")).toContain("20GB");
    expect(res.fallbackCard?.copyText).toContain("提取码: vip1");
  });
});
