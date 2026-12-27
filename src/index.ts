#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMediaFinderServer } from "./server.js";
import { redactString } from "./security/redactor.js";

async function main(): Promise<void> {
  const { server, pan115AuthManager, managedPanSouRunner } = createMediaFinderServer();
  let shuttingDown = false;

  const shutdown = async (exitCode?: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.race([
        Promise.allSettled([
          pan115AuthManager.closeActiveSession(),
          managedPanSouRunner.stop()
        ]),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3000);
          t.unref();
        })
      ]);
    } catch {
      // ignore cleanup errors on shutdown
    }
    if (exitCode !== undefined) {
      process.exit(exitCode);
    }
  };

  process.once("SIGINT", () => {
    void shutdown(0);
  });
  process.once("SIGTERM", () => {
    void shutdown(0);
  });
  process.stdin.once("end", () => {
    void shutdown();
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const msg = redactString(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.stderr.write(`[starfire-media-finder] Fatal error: ${msg}\n`);
  process.exit(1);
});
