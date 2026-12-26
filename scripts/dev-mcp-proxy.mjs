#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HotReloadMcpProxy, startProxyFromCli } from "../kits/evidence-dev-kit/scripts/hot-reload-proxy.mjs";

export { HotReloadMcpProxy, startProxyFromCli };

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  if (!process.env.DEV_HOT_RELOAD_TARGET && process.env.STARFIRE_DEV_TARGET) {
    process.env.DEV_HOT_RELOAD_TARGET = process.env.STARFIRE_DEV_TARGET;
  }
  if (!process.env.DEV_HOT_RELOAD_STATUS_FILE && process.env.STARFIRE_DEV_STATUS_FILE) {
    process.env.DEV_HOT_RELOAD_STATUS_FILE = process.env.STARFIRE_DEV_STATUS_FILE;
  }
  if (!process.env.DEV_HOT_RELOAD_DEBOUNCE_MS && process.env.STARFIRE_DEV_DEBOUNCE_MS) {
    process.env.DEV_HOT_RELOAD_DEBOUNCE_MS = process.env.STARFIRE_DEV_DEBOUNCE_MS;
  }
  startProxyFromCli();
}
