import { PgBoss } from "pg-boss";
import type { Job, JobWithMetadata, Queue, SendOptions } from "pg-boss";

/** Payload of a job on the deployments queue. */
export interface DeploymentJobData {
  deploymentId: string;
}

export interface DeploymentJobContext {
  jobId: string;
  signal: AbortSignal;
}

export type DeploymentJobHandler = (deploymentId: string, context: DeploymentJobContext) => Promise<unknown>;

type JobState = JobWithMetadata["state"];

/**
 * Durable deployment queue backed by pg-boss (schema "pgboss" in the app database).
 *
 * Job <-> deployment mapping: every job is sent with singletonKey = deploymentId (and
 * data.deploymentId), so isDeploymentJobActive() looks the job up with findJobs({ key }).
 * No extra column or event row is needed and the lookup works from any process.
 */

export const DEPLOYMENT_QUEUE = "deployments";
export const QUEUE_SCHEMA = "pgboss";
export const ACTIVE_JOB_STATES: readonly string[] = Object.freeze(["created", "retry", "active"] satisfies JobState[]);

const DEFAULT_BUILD_TIMEOUT_MS = 30 * 60_000;
const EXPIRE_GRACE_SECONDS = 600;
// Workers refresh the heartbeat every heartbeatSeconds/2; a crashed worker's job is failed
// by pg-boss's monitor shortly after it stops heart-beating (instead of waiting for expiry).
export const HEARTBEAT_SECONDS = 30;

/** Seconds a deploy job may stay active: the build timeout plus room for pull/run/health checks. */
export function computeExpireInSeconds(buildTimeoutMs: unknown = process.env.BUILD_TIMEOUT_MS): number {
  const ms = Number(buildTimeoutMs);
  const base = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_BUILD_TIMEOUT_MS;
  return Math.ceil(base / 1000) + EXPIRE_GRACE_SECONDS;
}

/** Send options for one deployment job. retryLimit 0: a half-done deploy must never silently retry. */
export function buildDeploymentJobOptions(
  deploymentId: unknown,
  { buildTimeoutMs }: { buildTimeoutMs?: unknown } = {},
): SendOptions & { singletonKey: string } {
  if (typeof deploymentId !== "string" || !deploymentId) {
    throw new Error("deploymentId is required");
  }
  return {
    singletonKey: deploymentId,
    retryLimit: 0,
    expireInSeconds: computeExpireInSeconds(buildTimeoutMs),
    heartbeatSeconds: HEARTBEAT_SECONDS,
  };
}

/** Queue-level defaults (jobs override expireInSeconds per send). */
export function buildQueueOptions({ buildTimeoutMs }: { buildTimeoutMs?: unknown } = {}): Omit<Queue, "name"> {
  return {
    retryLimit: 0,
    expireInSeconds: computeExpireInSeconds(buildTimeoutMs),
    heartbeatSeconds: HEARTBEAT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  };
}

/** Key for pg_advisory_xact_lock(hashtext(key)) serialising deployment creation per service+environment. */
export function deploymentLockKey(serviceId: string, environmentId: string): string {
  if (!serviceId || !environmentId) throw new Error("serviceId and environmentId are required");
  return `deploy:${serviceId}:${environmentId}`;
}

export const isActiveJobState = (state: string): boolean => ACTIVE_JOB_STATES.includes(state);

/** Parses a positive integer env value, falling back to `fallback`. */
export function parsePositiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// ---------------------------------------------------------------------------
// Lazy singleton
// ---------------------------------------------------------------------------

let boss: PgBoss | null = null;
let startPromise: Promise<PgBoss> | null = null;

function getBoss(): PgBoss {
  if (!boss) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for the deployment queue");
    boss = new PgBoss({ connectionString, schema: QUEUE_SCHEMA });
    boss.on("error", (error) => console.error("[queue] pg-boss error:", error));
  }
  return boss;
}

async function ensureQueue(instance: PgBoss): Promise<void> {
  const existing = await instance.getQueue(DEPLOYMENT_QUEUE).catch(() => null);
  if (existing) return;
  try {
    await instance.createQueue(DEPLOYMENT_QUEUE, buildQueueOptions());
  } catch (error) {
    // Another process may have created it concurrently.
    const again = await instance.getQueue(DEPLOYMENT_QUEUE).catch(() => null);
    if (!again) throw error;
  }
}

/** Starts pg-boss (idempotent) and makes sure the deployments queue exists. */
export function startQueue(): Promise<PgBoss> {
  if (!startPromise) {
    startPromise = (async () => {
      const instance = getBoss();
      await instance.start();
      await ensureQueue(instance);
      return instance;
    })().catch((error) => {
      startPromise = null;
      throw error;
    });
  }
  return startPromise;
}

/** Stops pg-boss. Handlers still running are given `timeoutMs` to settle. */
export async function stopQueue({ graceful = true, timeoutMs = 10_000 }: { graceful?: boolean; timeoutMs?: number } = {}): Promise<void> {
  if (!boss) return;
  const instance = boss;
  if (startPromise) await startPromise.catch(() => {});
  try {
    await instance.stop({ graceful, timeout: timeoutMs });
  } finally {
    boss = null;
    startPromise = null;
  }
}

/** Enqueues a deployment job. Resolves to the pg-boss job id. */
export async function enqueueDeployment(deploymentId: string): Promise<string> {
  const instance = await startQueue();
  const data: DeploymentJobData = { deploymentId };
  const jobId = await instance.send(DEPLOYMENT_QUEUE, data, buildDeploymentJobOptions(deploymentId));
  if (!jobId) throw new Error(`Deployment ${deploymentId} was not queued (duplicate job?)`);
  return jobId;
}

/**
 * Registers the deployment handler. `handler(deploymentId, { jobId, signal })` must resolve when the
 * deployment finished. Each pg-boss worker fetches one job at a time, so `concurrency` == parallel deploys.
 * Returns the work id (pass to stopWorkingDeployments).
 */
export async function workDeployments(
  handler: DeploymentJobHandler,
  { concurrency = 2 }: { concurrency?: number } = {},
): Promise<string> {
  const instance = await startQueue();
  return instance.work<Partial<DeploymentJobData> | null>(
    DEPLOYMENT_QUEUE,
    { batchSize: 1, localConcurrency: Math.max(1, concurrency), pollingIntervalSeconds: 1 },
    async (jobs: Job<Partial<DeploymentJobData> | null>[]) => {
      for (const job of jobs) {
        const deploymentId = job?.data?.deploymentId;
        if (!deploymentId) {
          console.warn(`[queue] job ${job?.id} has no deploymentId; skipping`);
          continue;
        }
        await handler(deploymentId, { jobId: job.id, signal: job.signal });
      }
    },
  );
}

/** Stops fetching new deployment jobs. With wait=true, resolves once in-flight handlers finish. */
export async function stopWorkingDeployments({ wait = false }: { wait?: boolean } = {}): Promise<void> {
  if (!boss || !startPromise) return;
  const instance = await startPromise.catch(() => null);
  if (!instance) return;
  await instance.offWork(DEPLOYMENT_QUEUE, { wait });
}

/** True when the deployment's job is still created/retry/active in pg-boss. */
export async function isDeploymentJobActive(deploymentId: string): Promise<boolean> {
  const instance = await startQueue();
  const jobs = await instance.findJobs<DeploymentJobData>(DEPLOYMENT_QUEUE, { key: deploymentId });
  return jobs.some((job) => isActiveJobState(job.state));
}
