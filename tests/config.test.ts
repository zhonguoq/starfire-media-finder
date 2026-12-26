import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, readRuntimeFileConfig, updateRuntimeFileConfig } from "../src/config.js";

describe("REQ-02 & REQ-06: Runtime non-secret config.json & timeout defaults", () => {
  it("reads non-secret settings from <STARFIRE_DATA_DIR>/config.json with env var precedence and 25s PanSou default timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "starfire-cfg-test-"));
    try {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          pansouBaseUrl: "http://127.0.0.1:8888",
          customSearchProviders: ["  https://search.example.com  ", ""],
          pansouTimeoutMs: 30000,
          pan115DefaultCid: "12345",
          pan115DefaultRemoteAccess: "tunnel",
          // Secret-like keys must never be loaded from config.json
          TMDB_API_KEY: "should-be-ignored"
        }),
        "utf8"
      );

      const fileCfg = readRuntimeFileConfig(dir);
      expect(fileCfg.pansouBaseUrl).toBe("http://127.0.0.1:8888");
      expect(fileCfg.customSearchProviders).toEqual(["https://search.example.com"]);
      expect(fileCfg.pansouTimeoutMs).toBe(30000);
      expect(fileCfg.pan115DefaultRemoteAccess).toBe("tunnel");
      expect(Object.keys(fileCfg)).not.toContain("TMDB_API_KEY");

      const loaded = loadConfig({ STARFIRE_DATA_DIR: dir });
      expect(loaded.pansouBaseUrl).toBe("http://127.0.0.1:8888");
      expect(loaded.pansouTimeoutMs).toBe(30000);
      expect(loaded.pan115DefaultCid).toBe("12345");
      expect(loaded.pan115DefaultRemoteAccess).toBe("tunnel");
      expect(loaded.httpTimeoutMs).toBe(10000);

      // Env var overrides config.json
      const overridden = loadConfig({
        STARFIRE_DATA_DIR: dir,
        PANSOU_BASE_URL: "http://127.0.0.1:9999",
        STARFIRE_PAN115_REMOTE_ACCESS: "local"
      });
      expect(overridden.pansouBaseUrl).toBe("http://127.0.0.1:9999");
      expect(overridden.pan115DefaultRemoteAccess).toBe("local");

      // Default pansouTimeoutMs without config.json is 25s & remoteAccess defaults to local
      const defaults = loadConfig({});
      expect(defaults.pansouTimeoutMs).toBe(25000);
      expect(defaults.pan115DefaultRemoteAccess).toBe("local");
      expect(defaults.pan115RootConfigured).toBe(false);
      expect(defaults.pan115DefaultFolderLabel).toBe("/");

      // REQ-19: updateRuntimeFileConfig writes allowlisted keys atomically and ignores secrets
      updateRuntimeFileConfig(dir, {
        pan115RootConfigured: true,
        pan115DefaultCid: "99887766",
        pan115DefaultFolderLabel: "/追剧",
        ...({ PAN115_COOKIE: "SHOULD_NOT_WRITE" } as Record<string, unknown>)
      });
      const afterUpdate = loadConfig({ STARFIRE_DATA_DIR: dir });
      expect(afterUpdate.pan115RootConfigured).toBe(true);
      expect(afterUpdate.pan115DefaultCid).toBe("99887766");
      expect(afterUpdate.pan115DefaultFolderLabel).toBe("/追剧");
      expect(Object.keys(readRuntimeFileConfig(dir))).not.toContain("PAN115_COOKIE");

      // Invalid non-numeric CID is rejected
      expect(() =>
        updateRuntimeFileConfig(dir, { pan115DefaultCid: "abc-not-digits" })
      ).toThrow(/digits only/);

      // F14: env PAN115_DEFAULT_CID overriding config.json must NOT inherit stale pan115DefaultFolderLabel
      const envOverride = loadConfig({ STARFIRE_DATA_DIR: dir, PAN115_DEFAULT_CID: "123456" });
      expect(envOverride.pan115DefaultCid).toBe("123456");
      expect(envOverride.pan115DefaultFolderLabel).toBeUndefined();
      const envRootOverride = loadConfig({ STARFIRE_DATA_DIR: dir, PAN115_DEFAULT_CID: "0" });
      expect(envRootOverride.pan115DefaultFolderLabel).toBe("/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
