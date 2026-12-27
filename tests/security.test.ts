import { describe, expect, it, vi } from "vitest";
import { OsKeychainSecretStore } from "../src/security/keychain.js";
import { containsSecretPattern, redactString, redactUnknown } from "../src/security/redactor.js";
import { assertSafeOutboundUrl, isPrivateIpOrLoopbackHost } from "../src/security/ssrf.js";

describe("REQ-06: Credential isolation, redaction & SSRF protection", () => {
  it("redacts BDUSS, STOKEN, Bearer tokens, refresh_token, and api_key in strings and objects", () => {
    const raw =
      'Cookie: BDUSS=FAKE_BDUSS_SECRET_999; STOKEN=FAKE_STOKEN_888 Authorization: Bearer eyJhbGciOi.fake.jwt refresh_token=rt_secret_123456 api_key=tmdb_secret_987';
    expect(containsSecretPattern(raw)).toBe(true);

    const scrubbed = redactString(raw);
    expect(scrubbed).not.toContain("FAKE_BDUSS_SECRET_999");
    expect(scrubbed).not.toContain("FAKE_STOKEN_888");
    expect(scrubbed).not.toContain("eyJhbGciOi.fake.jwt");
    expect(scrubbed).not.toContain("rt_secret_123456");
    expect(scrubbed).not.toContain("tmdb_secret_987");
    expect(scrubbed).toContain("BDUSS=[REDACTED]");
    expect(scrubbed).toContain("STOKEN=[REDACTED]");
    expect(scrubbed).toContain("Bearer [REDACTED]");

    const nested = redactUnknown({
      ok: true,
      debug: {
        refresh_token: "live_refresh_token_secret",
        note: "Header had BDUSS=abc123secret"
      }
    });
    expect(nested.debug.refresh_token).toBe("[REDACTED]");
    expect(nested.debug.note).toBe("Header had BDUSS=[REDACTED]");

    // 115 cookie values (UID/CID/SEID/KID) must be redacted without false-positives on harmless folder cid=0
    const pan115CookieRaw =
      "Cookie: UID=12345678_A1_1798276256; CID=abcdef0123456789; SEID=fedcba9876543210; KID=1122334455667788; target cid=0";
    const pan115Scrubbed = redactString(pan115CookieRaw);
    expect(pan115Scrubbed).toContain("UID=[REDACTED]");
    expect(pan115Scrubbed).toContain("CID=[REDACTED]");
    expect(pan115Scrubbed).toContain("SEID=[REDACTED]");
    expect(pan115Scrubbed).toContain("KID=[REDACTED]");
    expect(pan115Scrubbed).toContain("target cid=0");
    expect(pan115Scrubbed).not.toContain("12345678_A1_1798276256");
    expect(pan115Scrubbed).not.toContain("fedcba9876543210");

    // Lowercase uid triplet, JSON-encoded 115 cookie objects, and Starfire JSON secret keys must all be redacted
    expect(redactString("uid=12345678_A1_1798276256")).toBe("uid=[REDACTED]");
    // L5: socks5 / socks5h proxy userinfo passwords redacted
    expect(redactString("proxy=socks5://alice:topsecretpass@127.0.0.1:1080")).toBe(
      "proxy=socks5://alice:[REDACTED]@127.0.0.1:1080"
    );
    expect(redactString("proxy=socks5h://bob:s3cr3t@proxy.local:1080")).toBe(
      "proxy=socks5h://bob:[REDACTED]@proxy.local:1080"
    );

    const json115Obj = redactUnknown({
      cookie: {
        UID: "987654321_A1_1798276256",
        CID: "cidsecret1234567890abcdef",
        SEID: "seidsecret9876543210",
        KID: "kidsecret112233445566"
      },
      folder: { cid: "29881122", CID: "0" },
      PAN115_ACCESS_TOKEN: "secret_access_val",
      BAIDU_BDUSS: "secret_bduss_val",
      statusShape: { TMDB_API_KEY: { configured: true, source: "keychain" } }
    });
    expect(json115Obj.cookie.UID).toBe("[REDACTED]");
    expect(json115Obj.cookie.CID).toBe("[REDACTED]");
    expect(json115Obj.cookie.SEID).toBe("[REDACTED]");
    expect(json115Obj.cookie.KID).toBe("[REDACTED]");
    expect(json115Obj.PAN115_ACCESS_TOKEN).toBe("[REDACTED]");
    expect(json115Obj.BAIDU_BDUSS).toBe("[REDACTED]");
    // Harmless numeric folder CIDs and adapter status objects must remain untouched
    expect(json115Obj.folder).toEqual({ cid: "29881122", CID: "0" });
    expect(json115Obj.statusShape.TMDB_API_KEY).toEqual({ configured: true, source: "keychain" });

    const jsonStr = redactString(
      JSON.stringify({
        UID: "987654321_A1_1798276256",
        CID: "cidsecret1234567890abcdef",
        PAN115_ACCESS_TOKEN: "secret_access_val",
        cid: "29881122",
        TMDB_API_KEY: { configured: true }
      })
    );
    expect(jsonStr).not.toContain("987654321_A1_1798276256");
    expect(jsonStr).not.toContain("cidsecret1234567890abcdef");
    expect(jsonStr).not.toContain("secret_access_val");
    expect(jsonStr).toContain('"cid":"29881122"');
    expect(jsonStr).toContain('"TMDB_API_KEY":{"configured":true}');
  });

  it("blocks private IPs, loopback, cloud metadata, and unallowlisted domains (SSRF Guard)", () => {
    expect(isPrivateIpOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("169.254.169.254")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("10.0.0.5")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("192.168.1.10")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("::1")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("metadata.google.internal")).toBe(true);
    // M2: trailing dots, IPv4-mapped IPv6 hex form, and AWS ECS metadata 169.254.170.2
    expect(isPrivateIpOrLoopbackHost("metadata.google.internal.")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("[::ffff:a9fe:a9fe]")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("[::ffff:169.254.169.254]")).toBe(true);
    expect(isPrivateIpOrLoopbackHost("169.254.170.2")).toBe(true);

    expect(() => assertSafeOutboundUrl("https://169.254.169.254/latest/meta-data")).toThrow(/SSRF Guard/);
    expect(() => assertSafeOutboundUrl("https://metadata.google.internal./computeMetadata")).toThrow(/SSRF Guard/);
    expect(() => assertSafeOutboundUrl("https://[::ffff:169.254.169.254]/latest/meta-data")).toThrow(/SSRF Guard/);
    expect(() => assertSafeOutboundUrl("https://user:pass@api.themoviedb.org/3/search/movie")).toThrow(/embedded credentials/);
    expect(() => assertSafeOutboundUrl("http://api.themoviedb.org/3/search/movie")).toThrow(/non-HTTPS/);
    expect(() => assertSafeOutboundUrl("https://evil.example.com/steal")).toThrow(/unallowlisted/);

    // Allowlisted official APIs pass
    expect(assertSafeOutboundUrl("https://api.themoviedb.org/3/search/movie").hostname).toBe(
      "api.themoviedb.org"
    );
    expect(assertSafeOutboundUrl("https://api.bgm.tv/v0/search/subjects").hostname).toBe("api.bgm.tv");

    // Explicitly allowed self-hosted local PanSou passes when opted-in
    const localPanSou = assertSafeOutboundUrl("http://127.0.0.1:8888/api/search", {
      allowLocalHosts: ["127.0.0.1"],
      allowHttpForLocal: true
    });
    expect(localPanSou.port).toBe("8888");
  });

  it("OsKeychainSecretStore reads/writes via macOS security CLI and never leaks values in status", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const execMock = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (args[0] === "find-generic-password" && args.includes("TMDB_API_KEY")) {
        return { stdout: "super-secret-tmdb-value\n", stderr: "" };
      }
      if (args[0] === "add-generic-password") {
        return { stdout: "", stderr: "" };
      }
      throw new Error("SecKeychainSearchCopyNext: item not found");
    });

    const store = new OsKeychainSecretStore({
      serviceName: "starfire-test",
      platform: "darwin",
      env: {},
      exec: execMock
    });

    await store.setSecret("TMDB_API_KEY", "super-secret-tmdb-value");
    expect(calls[0]?.file).toBe("security");
    expect(calls[0]?.args).toEqual([
      "add-generic-password",
      "-U",
      "-s",
      "starfire-test",
      "-a",
      "TMDB_API_KEY",
      "-w",
      "super-secret-tmdb-value"
    ]);

    const val = await store.getSecret("TMDB_API_KEY");
    expect(val).toBe("super-secret-tmdb-value");

    const status = await store.getStatus();
    expect(status.TMDB_API_KEY).toEqual({ configured: true, source: "keychain" });
    expect(status.BAIDU_BDUSS).toEqual({ configured: false, source: "none" });
    expect(JSON.stringify(status)).not.toContain("super-secret-tmdb-value");
  });
});
