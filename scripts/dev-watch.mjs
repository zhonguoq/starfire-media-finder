#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startHotReloadWatch } from "../kits/evidence-dev-kit/scripts/hot-reload-watch.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await startHotReloadWatch({
  repoRoot: ROOT,
  sandboxRoot: process.env.STARFIRE_DEV_SANDBOX || undefined
});
