import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const KNOWN_SECRET_KEYS = [
  "TMDB_API_KEY",
  "TMDB_BEARER_TOKEN",
  "BGM_PAT",
  "PAN115_COOKIE",
  "PAN115_ACCESS_TOKEN",
  "PAN115_REFRESH_TOKEN",
  "PAN115_CLIENT_ID",
  "BAIDU_BDUSS",
  "BAIDU_STOKEN"
] as const;

export type SecretKey = (typeof KNOWN_SECRET_KEYS)[number];

export interface SecretStore {
  getSecret(key: SecretKey): Promise<string | undefined>;
  setSecret(key: SecretKey, value: string): Promise<void>;
  deleteSecret(key: SecretKey): Promise<boolean>;
  getStatus(): Promise<Record<SecretKey, { configured: boolean; source: "keychain" | "env" | "none" }>>;
}

export class MemorySecretStore implements SecretStore {
  private readonly store = new Map<SecretKey, string>();

  constructor(initial?: Partial<Record<SecretKey, string>>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        if (typeof v === "string" && v.length > 0) {
          this.store.set(k as SecretKey, v);
        }
      }
    }
  }

  async getSecret(key: SecretKey): Promise<string | undefined> {
    return this.store.get(key);
  }

  async setSecret(key: SecretKey, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async deleteSecret(key: SecretKey): Promise<boolean> {
    return this.store.delete(key);
  }

  async getStatus(): Promise<
    Record<SecretKey, { configured: boolean; source: "keychain" | "env" | "none" }>
  > {
    const status = {} as Record<
      SecretKey,
      { configured: boolean; source: "keychain" | "env" | "none" }
    >;
    for (const key of KNOWN_SECRET_KEYS) {
      const configured = this.store.has(key);
      status[key] = { configured, source: configured ? "keychain" : "none" };
    }
    return status;
  }
}

export interface OsKeychainOptions {
  serviceName?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  allowEnvFallback?: boolean;
  exec?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
}

export class OsKeychainSecretStore implements SecretStore {
  private readonly serviceName: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly allowEnvFallback: boolean;
  private readonly exec: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

  constructor(options: OsKeychainOptions = {}) {
    this.serviceName = options.serviceName ?? "starfire-media-finder";
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.exec =
      options.exec ??
      (async (file, args) => {
        const res = await execFileAsync(file, args, { timeout: 5000 });
        return { stdout: res.stdout, stderr: res.stderr };
      });
  }

  private async readFromOsKeychain(key: SecretKey): Promise<string | undefined> {
    try {
      if (this.platform === "darwin") {
        const { stdout } = await this.exec("security", [
          "find-generic-password",
          "-s",
          this.serviceName,
          "-a",
          key,
          "-w"
        ]);
        const value = stdout.trim();
        return value.length > 0 ? value : undefined;
      }
      if (this.platform === "linux") {
        const { stdout } = await this.exec("secret-tool", [
          "lookup",
          "service",
          this.serviceName,
          "account",
          key
        ]);
        const value = stdout.trim();
        return value.length > 0 ? value : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async getSecret(key: SecretKey): Promise<string | undefined> {
    const keychainVal = await this.readFromOsKeychain(key);
    if (keychainVal) {
      return keychainVal;
    }
    if (this.allowEnvFallback) {
      const envVal = this.env[key]?.trim();
      if (envVal) return envVal;
    }
    return undefined;
  }

  async setSecret(key: SecretKey, value: string): Promise<void> {
    if (!value || value.trim().length === 0) {
      throw new Error(`Refusing to store empty secret for key ${key}`);
    }
    if (this.platform === "darwin") {
      await this.exec("security", [
        "add-generic-password",
        "-U",
        "-s",
        this.serviceName,
        "-a",
        key,
        "-w",
        value
      ]);
      return;
    }
    if (this.platform === "linux") {
      throw new Error(
        `On Linux, store "${key}" using: printf '%s' '<VALUE>' | secret-tool store --label="Starfire ${key}" service "${this.serviceName}" account "${key}"`
      );
    }
    throw new Error(`Unsupported OS keychain platform "${this.platform}" for direct write.`);
  }

  async deleteSecret(key: SecretKey): Promise<boolean> {
    try {
      if (this.platform === "darwin") {
        await this.exec("security", [
          "delete-generic-password",
          "-s",
          this.serviceName,
          "-a",
          key
        ]);
        return true;
      }
      if (this.platform === "linux") {
        await this.exec("secret-tool", ["clear", "service", this.serviceName, "account", key]);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<
    Record<SecretKey, { configured: boolean; source: "keychain" | "env" | "none" }>
  > {
    const result = {} as Record<
      SecretKey,
      { configured: boolean; source: "keychain" | "env" | "none" }
    >;
    for (const key of KNOWN_SECRET_KEYS) {
      const fromKeychain = await this.readFromOsKeychain(key);
      if (fromKeychain) {
        result[key] = { configured: true, source: "keychain" };
        continue;
      }
      if (this.allowEnvFallback && this.env[key]?.trim()) {
        result[key] = { configured: true, source: "env" };
        continue;
      }
      result[key] = { configured: false, source: "none" };
    }
    return result;
  }
}
