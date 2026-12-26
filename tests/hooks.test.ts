import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = resolve(process.cwd(), "plugins/starfire-media-finder");
const WRITE_GATE_SCRIPT = resolve(PLUGIN_ROOT, "scripts/write-gate.mjs");
const SECRET_GUARD_SCRIPT = resolve(PLUGIN_ROOT, "scripts/secret-guard.mjs");

function runHook(scriptPath: string, payload: unknown): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    cwd: PLUGIN_ROOT
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("REQ-06: Antigravity Lifecycle Hooks (PreToolUse & PostToolUse)", () => {
  it("PreToolUse write-gate forces explicit user approval for 115 and Baidu write tools", () => {
    const out115 = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_115",
        name: "add_115_offline_task",
        args: { urls: ["magnet:?xt=urn:btih:123456"] }
      }
    });
    expect(out115.decision).toBe("force_ask");
    expect(String(out115.reason)).toContain("add_115_offline_task");

    const out115Share = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_115_share",
        name: "save_115_share_link",
        args: { shareUrl: "https://115cdn.com/s/sww09p036i1", extractCode: "GWEB" }
      }
    });
    expect(out115Share.decision).toBe("force_ask");
    expect(String(out115Share.reason)).toContain("save_115_share_link");

    const out115Season = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_115_season",
        name: "save_115_season_pack",
        args: { packId: "season-01", folderPath: "/三体/Season 01" }
      }
    });
    expect(out115Season.decision).toBe("force_ask");
    expect(String(out115Season.reason)).toContain("save_115_season_pack");

    const outBaidu = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_baidu",
        name: "transfer_to_baidu",
        args: { shareUrl: "https://pan.baidu.com/s/1test", extractCode: "1234" }
      }
    });
    expect(outBaidu.decision).toBe("force_ask");
  });

  it("PreToolUse write-gate denies plaintext secrets passed via '=' OR JSON keys (bduss/access_token)", () => {
    const outEq = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak",
        name: "transfer_to_baidu",
        args: { shareUrl: "https://pan.baidu.com/s/1test", cookie: "BDUSS=FAKE_TEST_BDUSS_VALUE" }
      }
    });
    expect(outEq.decision).toBe("deny");
    expect(String(outEq.reason)).toContain("OS Keychain");

    const outJsonKey = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_json",
        name: "transfer_to_baidu",
        args: { shareUrl: "https://pan.baidu.com/s/1test", bduss: "FAKE_JSON_SECRET_123456" }
      }
    });
    expect(outJsonKey.decision).toBe("deny");

    const outAccessToken = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_token",
        name: "add_115_offline_task",
        args: { urls: ["magnet:?xt=urn:btih:1"], access_token: "115_SECRET_TOKEN_999" }
      }
    });
    expect(outAccessToken.decision).toBe("deny");

    const out115Cookie = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_115_cookie",
        name: "save_115_share_link",
        args: { shareUrl: "https://115.com/s/abc", note: "SEID=fedcba9876543210abcd" }
      }
    });
    expect(out115Cookie.decision).toBe("deny");

    const out115JsonUid = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_115_uid",
        name: "save_115_share_link",
        args: { UID: "987654321_A1_1798276256", CID: "cidsecret1234567890abcdef" }
      }
    });
    expect(out115JsonUid.decision).toBe("deny");

    const outStarfireKey = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_keyname",
        name: "add_115_offline_task",
        args: { PAN115_ACCESS_TOKEN: "secret_token_999" }
      }
    });
    expect(outStarfireKey.decision).toBe("deny");

    const outSeasonLeak = runHook(WRITE_GATE_SCRIPT, {
      hookEventName: "PreToolUse",
      toolCall: {
        id: "toolu_leak_season",
        name: "save_115_season_pack",
        args: { packId: "season-01", cookie: "SEID=fedcba9876543210abcd" }
      }
    });
    expect(outSeasonLeak.decision).toBe("deny");
  });

  it("PostToolUse secret-guard leaves clean calls untouched and overwrites results when fake BDUSS/refresh_token leaks", () => {
    const clean = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: {
        id: "toolu_clean",
        name: "search_media_resources",
        args: { query: "沙丘2 4K" }
      }
    });
    expect(clean).toEqual({});

    const leaked = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: {
        id: "toolu_leaked",
        name: "transfer_to_baidu",
        args: { shareUrl: "https://pan.baidu.com/s/1test" }
      },
      error: "Upstream debug dump: Cookie BDUSS=FAKE_LEAKED_BDUSS_987654; STOKEN=FAKE_STOKEN_111"
    });
    expect(typeof leaked.overwriteResult).toBe("string");
    expect(String(leaked.overwriteResult)).toContain("REDACTED");
    expect(String(leaked.overwriteResult)).not.toContain("FAKE_LEAKED_BDUSS_987654");

    const leaked115 = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: {
        id: "toolu_leaked_115",
        name: "save_115_share_link",
        args: { shareUrl: "https://115.com/s/test" }
      },
      result: "Upstream error UID=123456_A1_1798276256; SEID=fedcba9876543210abcd"
    });
    expect(String(leaked115.overwriteResult)).toContain("REDACTED");
    expect(String(leaked115.overwriteResult)).not.toContain("fedcba9876543210abcd");

    const leakedJson115 = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: { id: "toolu_leaked_json_115", name: "check_115_qr_login", args: {} },
      result: JSON.stringify({ UID: "987654321_A1_1798276256", CID: "cidsecret1234567890abcdef" })
    });
    expect(String(leakedJson115.overwriteResult)).toContain("REDACTED");

    // Adapter status object shape must NOT trigger false-positive redaction
    const cleanStatus = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: { id: "toolu_status", name: "check_adapter_status", args: {} },
      result: JSON.stringify({
        credentials: { TMDB_API_KEY: { configured: true, source: "keychain" } },
        targetCid: "29881122"
      })
    });
    expect(cleanStatus).toEqual({});

    // 19-digit numeric targetCid from save_115_season_pack & list_115_folders must NOT trigger false-positive redaction
    const cleanSeasonResult = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: { id: "toolu_season_ok", name: "save_115_season_pack", args: { packId: "season-01" } },
      result: JSON.stringify({
        ok: true,
        targetCid: "3081928374650192837",
        folderPath: "/三体/Season 01",
        succeededCount: 2
      })
    });
    expect(cleanSeasonResult).toEqual({});

    const cleanFoldersResult = runHook(SECRET_GUARD_SCRIPT, {
      hookEventName: "PostToolUse",
      toolCall: { id: "toolu_folders_ok", name: "list_115_folders", args: {} },
      result: JSON.stringify({ ok: true, folders: [{ cid: "3081928374650192837", name: "追剧" }] })
    });
    expect(cleanFoldersResult).toEqual({});
  });
});
