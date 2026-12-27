const REDACTED = "[REDACTED]";

interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: RedactionRule[] = [
  {
    name: "baidu_bduss",
    pattern: /(BDUSS\s*=\s*)([^\s;,"'&]+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "baidu_stoken",
    pattern: /(STOKEN\s*=\s*)([^\s;,"'&]+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "baidu_bdstoken",
    pattern: /(bdstoken\s*[=:]\s*["']?)([A-Za-z0-9._-]{8,})(["']?)/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "pan115_uid_cookie_triplet",
    pattern: /(\buid\s*=\s*)(\d+_[A-Za-z0-9]+_\d+)/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_uid_cookie_long",
    pattern: /(\bUID\s*=\s*)([A-Za-z0-9._-]{12,})/g,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_cid_cookie",
    pattern: /(\bCID\s*=\s*)([A-Za-z0-9._-]{12,})/g,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_seid_cookie",
    pattern: /(\bSEID\s*=\s*)([A-Za-z0-9._-]{12,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_kid_cookie",
    pattern: /(\bKID\s*=\s*)([A-Za-z0-9._-]{12,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "pan115_json_uid",
    pattern: /("UID"\s*:\s*")(\d+_[A-Za-z0-9]+_\d+|[A-Za-z0-9._-]{12,})(")/g,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "pan115_json_cid",
    pattern: /("CID"\s*:\s*")(?=[A-Za-z0-9._-]{16,}")(?=.*[A-Za-z])([A-Za-z0-9._-]+)(")/g,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "bearer_token",
    pattern: /(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "basic_auth_token",
    pattern: /(Basic\s+)([A-Za-z0-9+/=]{8,})/gi,
    replacement: `$1${REDACTED}`
  },
  {
    name: "url_userinfo_password",
    pattern: /((?:https?|socks5h?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "json_secret_fields",
    pattern:
      /("(?:refresh_token|access_token|api_key|apiKey|bduss|stoken|cookie|pan115_cookie|pan115_access_token|pan115_refresh_token|baidu_bduss|baidu_stoken|tmdb_api_key|tmdb_bearer_token|bgm_pat|seid|kid|authorization|token|client_secret)"\s*:\s*")([^"]+)(")/gi,
    replacement: `$1${REDACTED}$3`
  },
  {
    name: "kv_secret_fields",
    pattern:
      /(\b(?:refresh_token|access_token|api_key|TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_COOKIE|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID)\s*[=:]\s*)([^\s&;,"']+)/gi,
    replacement: `$1${REDACTED}`
  }
];

export function redactString(input: string): string {
  let output = input;
  for (const rule of REDACTION_RULES) {
    output = output.replace(rule.pattern, rule.replacement);
  }
  return output;
}

export function containsSecretPattern(input: string): boolean {
  return redactString(input) !== input;
}

const SENSITIVE_KEY_PATTERN =
  /^(?:bduss|stoken|bdstoken|cookie|pan115_?cookie|pan115_?access_?token|pan115_?refresh_?token|baidu_?bduss|baidu_?stoken|tmdb_?api_?key|tmdb_?bearer_?token|seid|kid|authorization|refresh_?token|access_?token|api_?key|client_?secret|bgm_?pat|password|secret)$/i;

const PAN115_UID_VALUE_PATTERN = /^(?:\d+_[A-Za-z0-9]+_\d+|[A-Za-z0-9._-]{12,})$/;
const PAN115_CID_VALUE_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9._-]{16,}$/;

export function redactUnknown<T>(value: T): T {
  if (typeof value === "string") {
    return redactString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) {
        if (
          SENSITIVE_KEY_PATTERN.test(k) ||
          (k === "UID" && PAN115_UID_VALUE_PATTERN.test(v)) ||
          (k === "CID" && PAN115_CID_VALUE_PATTERN.test(v))
        ) {
          out[k] = REDACTED;
          continue;
        }
      }
      out[k] = redactUnknown(v);
    }
    return out as T;
  }
  return value;
}
