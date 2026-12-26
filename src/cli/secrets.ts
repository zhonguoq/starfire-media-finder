#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadConfig } from "../config.js";
import { KNOWN_SECRET_KEYS, OsKeychainSecretStore, type SecretKey } from "../security/keychain.js";
import { redactString } from "../security/redactor.js";

function isKnownSecretKey(key: string): key is SecretKey {
  return (KNOWN_SECRET_KEYS as readonly string[]).includes(key);
}

function printUsage(): void {
  const invoked = process.argv[1] ?? "scripts/secrets-cli.mjs";
  output.write(
    [
      "Starfire Media Finder — OS Keychain Secret Manager",
      "",
      "Usage:",
      `  node ${invoked} status                Show configured keys (never prints secret values)`,
      `  node ${invoked} set <KEY>             Interactively save a secret into OS Keychain`,
      `  node ${invoked} delete <KEY>          Remove a secret from OS Keychain`,
      "",
      `Supported keys: ${KNOWN_SECRET_KEYS.join(", ")}`,
      ""
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const [, , cmd, keyArg] = process.argv;
  const config = loadConfig();
  const store = new OsKeychainSecretStore({ serviceName: config.keychainServiceName });

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  if (cmd === "status") {
    const status = await store.getStatus();
    output.write(`Keychain Service: ${config.keychainServiceName}\n`);
    for (const [k, info] of Object.entries(status)) {
      const badge = info.configured ? `CONFIGURED (${info.source})` : "NOT SET";
      output.write(`  - ${k}: ${badge}\n`);
    }
    return;
  }

  if (!keyArg || !isKnownSecretKey(keyArg)) {
    output.write(`Invalid or missing secret key. Allowed keys: ${KNOWN_SECRET_KEYS.join(", ")}\n`);
    process.exit(1);
  }

  if (cmd === "delete") {
    const removed = await store.deleteSecret(keyArg);
    output.write(removed ? `Deleted ${keyArg} from OS Keychain.\n` : `Key ${keyArg} was not found.\n`);
    return;
  }

  if (cmd === "set") {
    const rl = createInterface({ input, output });
    try {
      const val = (await rl.question(`Enter secret value for ${keyArg} (stored in OS Keychain, never logged): `)).trim();
      if (!val) {
        output.write("Aborted: empty value.\n");
        process.exit(1);
      }
      await store.setSecret(keyArg, val);
      output.write(`Saved ${keyArg} securely to OS Keychain service "${config.keychainServiceName}".\n`);
    } finally {
      rl.close();
    }
    return;
  }

  printUsage();
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`Error: ${redactString((err as Error).message)}\n`);
  process.exit(1);
});
