import "dotenv/config";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { errorMessage } from "./lib/errorInfo.js";
import {
  isDeploymentJobActive,
  parsePositiveInt,
  startQueue,
  stopQueue,
  stopWorkingDeployments,
  workDeployments,
} from "./lib/queue.js";
import {
  abortAllRuns,
  getActiveRunIds,
  getDriver,
  handleControlMessage,
  runDeployment,
  waitForActiveRuns,
} from "./services/deployer.js";
import * as deploymentEvents from "./services/deploymentEvents.js";

/**
 * Deployment worker: consumes the durable "deployments" queue and executes deploys.
 * Runs standalone (`npm run worker`) or embedded in the API process (EMBEDDED_WORKER, see index.js).
 */

export interface Worker {
  stop(): Promise<void>;
}

async function startOptionalLoop<T>(label: string, loader: () => Promise<T | null | undefined>): Promise<T | null> {
  try {
    return (await loader()) ?? null;
  } catch (error) {
    console.warn(`[worker] ${label} unavailable:`, errorMessage(error));
    return null;
  }
}

/**
 * Starts the worker. Resolves to { stop(): Promise<void> }.
 * ownsQueue=true (standalone) also stops pg-boss on stop().
 */
export async function startWorker({ ownsQueue = true }: { ownsQueue?: boolean } = {}): Promise<Worker> {
  const concurrency = parsePositiveInt(process.env.WORKER_CONCURRENCY, 2);
  const shutdownTimeoutMs = parsePositiveInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 30_000);
  const reconcileIntervalMs = parsePositiveInt(process.env.RECONCILE_INTERVAL_MS, 60_000);

  await startQueue();
  const driver = await getDriver();

  // Cross-process stop requests ("deployment.stop") for runs owned by this process.
  let unsubscribeControl = () => {};
  if (typeof deploymentEvents.onControl === "function") {
    unsubscribeControl = deploymentEvents.onControl((message) => {
      handleControlMessage(message).catch((error) => console.error("[worker] control handler failed:", error));
    });
  } else {
    console.warn("[worker] deploymentEvents.onControl unavailable; cross-process stop disabled");
  }

  let stopping = false;
  await workDeployments(
    async (deploymentId, { jobId, signal }) => {
      if (stopping) {
        // Claimed while shutting down: never half-run it; fail it explicitly (no silent retries).
        await deploymentEvents.recordEvent(deploymentId, deploymentEvents.EVENT_TYPES.ERROR, "Worker shut down");
        await deploymentEvents.setStatus(deploymentId, "FAILED", "Worker shut down").catch(() => {});
        return;
      }
      console.log(`[worker] deployment ${deploymentId} started (job ${jobId})`);
      await runDeployment(deploymentId, { signal });
      console.log(`[worker] deployment ${deploymentId} finished`);
    },
    { concurrency },
  );

  const stopReconcile = await startOptionalLoop("reconciler", async () => {
    const { startReconcileLoop } = await import("./services/reconciler.js");
    if (typeof startReconcileLoop !== "function") return null;
    // First pass runs immediately (startup reconciliation), then every intervalMs.
    return startReconcileLoop({ intervalMs: reconcileIntervalMs, isJobActive: isDeploymentJobActive });
  });

  const stopMaintenance = await startOptionalLoop("maintenance", async () => {
    const { startMaintenanceLoop } = await import("./services/maintenance.js");
    return typeof startMaintenanceLoop === "function" ? startMaintenanceLoop() : null;
  });

  console.log(
    `[worker] started: pid=${process.pid} concurrency=${concurrency} driver=${driver} ` +
      `reconcileIntervalMs=${reconcileIntervalMs} shutdownTimeoutMs=${shutdownTimeoutMs} ` +
      `reconciler=${stopReconcile ? "on" : "off"} maintenance=${stopMaintenance ? "on" : "off"}`,
  );

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      console.log("[worker] shutting down: no longer taking jobs");
      try {
        await stopWorkingDeployments({ wait: false });
      } catch (error) {
        console.error("[worker] unable to stop job polling:", error);
      }
      try {
        stopReconcile?.();
      } catch {}
      try {
        stopMaintenance?.();
      } catch {}

      const running = getActiveRunIds();
      if (running.length > 0) {
        console.log(`[worker] waiting up to ${shutdownTimeoutMs}ms for ${running.length} deployment(s)`);
        const finished = await waitForActiveRuns(shutdownTimeoutMs);
        if (!finished) {
          console.warn(`[worker] aborting ${getActiveRunIds().length} deployment(s): Worker shut down`);
          await abortAllRuns();
        }
      }
      try {
        unsubscribeControl();
      } catch {}
      if (ownsQueue) {
        await stopQueue({ graceful: true, timeoutMs: 5_000 }).catch((error) =>
          console.error("[worker] unable to stop queue:", error),
        );
      }
      console.log("[worker] stopped");
    })();
    return stopPromise;
  };

  return { stop };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const a = pathToFileURL(path.resolve(entry)).href;
    const b = import.meta.url;
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  startWorker({ ownsQueue: true })
    .then(({ stop }) => {
      let signalled = false;
      const shutdown = (signal: NodeJS.Signals) => {
        if (signalled) return;
        signalled = true;
        console.log(`[worker] ${signal} received`);
        stop()
          .then(() => process.exit(0))
          .catch((error: unknown) => {
            console.error("[worker] shutdown failed:", error);
            process.exit(1);
          });
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((error) => {
      console.error("[worker] failed to start:", error);
      process.exit(1);
    });
}
