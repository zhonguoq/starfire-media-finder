import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, readRuntimeFileConfig } from "../src/config.js";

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
          // Secret-like keys must never be loaded from config.json
          TMDB_API_KEY: "should-be-ignored"
        }),
        "utf8"
      );

      const fileCfg = readRuntimeFileConfig(dir);
      expect(fileCfg.pansouBaseUrl).toBe("http://127.0.0.1:8888");
      expect(fileCfg.customSearchProviders).toEqual(["https://search.example.com"]);
      expect(fileCfg.pansouTimeoutMs).toBe(30000);
      expect(Object.keys(fileCfg)).not.toContain("TMDB_API_KEY");

      const loaded = loadConfig({ STARFIRE_DATA_DIR: dir });
      expect(loaded.pansouBaseUrl).toBe("http://127.0.0.1:8888");
      expect(loaded.pansouTimeoutMs).toBe(30000);
      expect(loaded.pan115DefaultCid).toBe("12345");
      expect(loaded.httpTimeoutMs).toBe(10000);

      // Env var overrides config.json
      const overridden = loadConfig({
        STARFIRE_DATA_DIR: dir,
        PANSOU_BASE_URL: "http://127.0.0.1:9999"
      });
      expect(overridden.pansouBaseUrl).toBe("http://127.0.0.1:9999");

      // Default pansouTimeoutMs without config.json is 25s
      const defaults = loadConfig({});
      expect(defaults.pansouTimeoutMs).toBe(25000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
