#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHotReloadAgy } from "../kits/evidence-dev-kit/scripts/hot-reload-agy.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
launchHotReloadAgy({
  repoRoot: ROOT,
  sandboxRoot: process.env.STARFIRE_DEV_SANDBOX || undefined,
  agyArgs: process.argv.slice(2)
});
