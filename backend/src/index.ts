import "dotenv/config";
import app from "./app.js";
import { startQueue, stopQueue } from "./lib/queue.js";
import type { Worker } from "./worker.js";

const PORT = process.env.PORT || 5000;
// Default true so `npm run dev` deploys without a second process; compose sets it to "false".
const EMBEDDED_WORKER = process.env.EMBEDDED_WORKER !== "false";

async function main() {
  // The API only sends jobs; starting here surfaces queue/DB problems at boot.
  await startQueue();

  let worker: Worker | null = null;
  if (EMBEDDED_WORKER) {
    const { startWorker } = await import("./worker.js");
    worker = await startWorker({ ownsQueue: false });
  }

  const server = app.listen(PORT, () => {
    console.log(`DevForge backend running on port ${PORT} (embedded worker: ${EMBEDDED_WORKER ? "on" : "off"})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received: shutting down`);
    const forceExit = setTimeout(() => process.exit(1), 60_000);
    forceExit.unref();
    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // SSE streams keep connections open; drop idle/open ones so close() can finish.
        server.closeIdleConnections?.();
        setTimeout(() => server.closeAllConnections?.(), 5_000).unref();
      });
      if (worker) await worker.stop();
      await stopQueue({ graceful: true, timeoutMs: 5_000 });
      process.exit(0);
    } catch (error) {
      console.error("Shutdown failed:", error);
      process.exit(1);
    }
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("Failed to start DevForge backend:", error);
  process.exit(1);
});
