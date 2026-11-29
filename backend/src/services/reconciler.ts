import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { errorMessage } from "../lib/errorInfo.js";
import { prisma } from "../lib/prisma.js";
import { getDriver, isRunActive, removeContainersForDeployment } from "./deployer.js";
import { ACTIVE_STATUSES, EVENT_TYPES, recordEvent, setStatus } from "./deploymentEvents.js";

/**
 * Reconciles the database with reality after crashes/restarts:
 *  (a) in-progress deployments whose job is gone -> FAILED (containers removed)
 *  (b) RUNNING deployments with no running container -> FAILED ("lost")
 *  (c) devforge-labelled containers of unknown/terminal deployments -> orphans (removed only if
 *      RECONCILE_REMOVE_ORPHANS=true). Containers without the devforge.deployment label are never touched.
 *
 * Env: RECONCILE_STALE_MS (default 45 min; used only when no isJobActive is provided),
 *      RECONCILE_GRACE_MS (default 2 min; deployments updated more recently are never touched),
 *      RECONCILE_REMOVE_ORPHANS ("true" to docker rm -f orphans).
 */

/** One devforge-labelled container from `docker ps -a --format "{{json .}}"`. */
export interface DockerContainer {
  id: string;
  name: string;
  state: string;
  running: boolean;
  labels: Record<string, string>;
  deploymentId: string | null;
  serviceId: string | null;
  environmentId: string | null;
}

/** A container known to carry the devforge.deployment label. */
export type LabelledDockerContainer = DockerContainer & { deploymentId: string };

/** Raw row of `docker ps --format "{{json .}}"` (only the fields read here). */
interface DockerPsRow {
  ID?: unknown;
  Names?: unknown;
  State?: unknown;
  Labels?: unknown;
}

export interface ReconcileSummary {
  interrupted: number;
  lost: number;
  orphansFound: number;
  orphansRemoved: number;
  skipped?: boolean;
}

export type IsJobActive = (deploymentId: string) => Promise<boolean> | boolean;

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const TERMINAL_STATUSES: readonly string[] = Object.freeze(["FAILED", "STOPPED", "ROLLED_BACK"]);
export const DEPLOYMENT_LABEL = "devforge.deployment";
const INTERRUPTED_MESSAGE = "Interrupted: worker stopped before the deployment finished";
const LOST_MESSAGE = "Containers are no longer running";

const envMs = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Parses docker's "a=b,c=d" label string (or an object) into an object. */
export function parseLabels(labels: unknown): Record<string, string> {
  if (!labels) return {};
  // docker emits labels as a string; an object form is passed through as-is (string values).
  if (typeof labels === "object") return { ...(labels as Record<string, string>) };
  const result: Record<string, string> = {};
  for (const part of String(labels).split(",")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return result;
}

/**
 * Parses one line of `docker ps -a --format "{{json .}}"`.
 * Returns {id, name, state, running, labels, deploymentId, serviceId, environmentId} or null.
 */
export function parseDockerPsLine(line: unknown): DockerContainer | null {
  const text = String(line ?? "").trim();
  if (!text) return null;
  let raw: DockerPsRow | null;
  try {
    raw = JSON.parse(text) as DockerPsRow | null; // shape checked below
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !raw.ID) return null;
  const labels = parseLabels(raw.Labels);
  const state = String(raw.State ?? "").toLowerCase();
  return {
    id: String(raw.ID),
    name: String(raw.Names ?? ""),
    state,
    running: state === "running",
    labels,
    deploymentId: labels[DEPLOYMENT_LABEL] || null,
    serviceId: labels["devforge.service"] || null,
    environmentId: labels["devforge.environment"] || null,
  };
}

/** Parses full `docker ps` output, keeping only containers that carry the devforge.deployment label. */
export function parseDockerPsOutput(stdout: unknown): LabelledDockerContainer[] {
  return String(stdout ?? "")
    .split(/\r?\n/)
    .map(parseDockerPsLine)
    .filter((container): container is LabelledDockerContainer => Boolean(container && container.deploymentId));
}

/**
 * containers: parsed containers (devforge-labelled).
 * statuses: deploymentId -> status; must include every RUNNING deployment and every deployment
 *   referenced by a container that exists.
 * Returns lost = RUNNING deployment ids with zero running containers; orphans = containers whose
 * deployment is unknown or terminal (including lost ones, which become FAILED).
 */
export function classifyContainers<C extends Pick<DockerContainer, "deploymentId" | "running">>(
  containers: C[],
  statuses: Map<string, string> | Record<string, string> | null | undefined,
): { lost: string[]; orphans: C[] } {
  const map = statuses instanceof Map ? statuses : new Map(Object.entries(statuses ?? {}));
  const runningByDeployment = new Map<string, number>();
  for (const container of containers) {
    if (!container?.deploymentId) continue;
    if (container.running) {
      runningByDeployment.set(container.deploymentId, (runningByDeployment.get(container.deploymentId) ?? 0) + 1);
    }
  }

  const lost: string[] = [];
  for (const [id, status] of map) {
    if (status === "RUNNING" && !runningByDeployment.get(id)) lost.push(id);
  }
  const lostSet = new Set(lost);

  const orphans = containers.filter((container) => {
    if (!container?.deploymentId) return false;
    const status = map.get(container.deploymentId);
    return status === undefined || TERMINAL_STATUSES.includes(status) || lostSet.has(container.deploymentId);
  });

  return { lost, orphans };
}

// ---------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------

function exec(command: string, args: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, { shell: false, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: String(errorMessage(error)) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || String(error?.message ?? error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function listDevforgeContainers(): Promise<LabelledDockerContainer[]> {
  const result = await exec("docker", ["ps", "-a", "--filter", `label=${DEPLOYMENT_LABEL}`, "--format", "{{json .}}"]);
  if (result.code !== 0) throw new Error(`docker ps failed: ${result.stderr.trim()}`);
  return parseDockerPsOutput(result.stdout);
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

async function isStillActive(
  deployment: { id: string; updatedAt: Date },
  isJobActive: IsJobActive | undefined,
  now: number,
): Promise<boolean> {
  if (isRunActive(deployment.id)) return true;
  const age = now - new Date(deployment.updatedAt).getTime();
  if (age < envMs("RECONCILE_GRACE_MS", 2 * 60_000)) return true;
  if (typeof isJobActive === "function") {
    try {
      return Boolean(await isJobActive(deployment.id));
    } catch (error) {
      console.error(`Reconciler: isJobActive failed for ${deployment.id}; assuming active:`, errorMessage(error));
      return true;
    }
  }
  return age < envMs("RECONCILE_STALE_MS", 45 * 60_000);
}

async function reconcile({ isJobActive }: { isJobActive?: IsJobActive } = {}): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { interrupted: 0, lost: 0, orphansFound: 0, orphansRemoved: 0 };
  const now = Date.now();

  // (a) Interrupted in-progress deployments.
  const active = await prisma.deployment.findMany({
    where: { status: { in: [...ACTIVE_STATUSES] } },
    select: { id: true, updatedAt: true },
  });
  for (const deployment of active) {
    if (await isStillActive(deployment, isJobActive, now)) continue;
    try {
      await setStatus(deployment.id, "FAILED", INTERRUPTED_MESSAGE, { reconciler: true });
      summary.interrupted += 1;
      if ((await getDriver()) === "docker") await removeContainersForDeployment(deployment.id);
    } catch (error) {
      console.error(`Reconciler: unable to fail interrupted deployment ${deployment.id}:`, error);
    }
  }

  if ((await getDriver()) !== "docker") return summary;

  // (b) + (c) Compare RUNNING deployments and labelled containers.
  const containers = await listDevforgeContainers();
  const referencedIds = [...new Set(containers.map((c) => c.deploymentId))];
  const rows = await prisma.deployment.findMany({
    where: { OR: [{ status: "RUNNING" }, { id: { in: referencedIds } }] },
    select: { id: true, status: true, updatedAt: true },
  });
  const statuses = new Map(rows.map((row) => [row.id, row.status]));
  const { lost, orphans } = classifyContainers(containers, statuses);

  const grace = envMs("RECONCILE_GRACE_MS", 2 * 60_000);
  const updatedAt = new Map(rows.map((row) => [row.id, new Date(row.updatedAt).getTime()]));
  const skippedLost = new Set<string>();
  for (const id of lost) {
    if (isRunActive(id) || now - (updatedAt.get(id) ?? 0) < grace) {
      skippedLost.add(id);
      continue;
    }
    try {
      await recordEvent(id, EVENT_TYPES.ERROR, LOST_MESSAGE, { reconciler: true });
      await setStatus(id, "FAILED", LOST_MESSAGE, { reconciler: true });
      summary.lost += 1;
    } catch (error) {
      skippedLost.add(id);
      console.error(`Reconciler: unable to fail lost deployment ${id}:`, error);
    }
  }

  const finalOrphans = orphans.filter((c) => !skippedLost.has(c.deploymentId));
  summary.orphansFound = finalOrphans.length;
  if (finalOrphans.length > 0 && process.env.RECONCILE_REMOVE_ORPHANS === "true") {
    // Only ids from the label-filtered listing are ever removed.
    const ids = finalOrphans.map((c) => c.id);
    const result = await exec("docker", ["rm", "-f", ...ids]);
    if (result.code === 0) summary.orphansRemoved = ids.length;
    else console.error("Reconciler: docker rm -f failed:", result.stderr.trim());
  } else if (finalOrphans.length > 0) {
    console.warn(
      `Reconciler: ${finalOrphans.length} orphan container(s) found (set RECONCILE_REMOVE_ORPHANS=true to remove):`,
      finalOrphans.map((c) => c.name || c.id).join(", "),
    );
  }

  return summary;
}

/**
 * Runs one reconciliation pass under a Postgres advisory lock so only one worker reconciles at a time.
 * Uses a transaction-scoped lock (pg_try_advisory_xact_lock) held on one pooled connection for the
 * duration of the pass, so it is released automatically even if the process dies.
 * Returns the summary, or {skipped: true, ...zeros} when another worker holds the lock.
 */
export async function runReconciliation({ isJobActive }: { isJobActive?: IsJobActive } = {}): Promise<ReconcileSummary> {
  const empty = { interrupted: 0, lost: 0, orphansFound: 0, orphansRemoved: 0 };
  let summary: ReconcileSummary = { ...empty, skipped: true };
  await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('devforge:reconcile')) AS locked`;
      if (!rows?.[0]?.locked) return;
      summary = await reconcile({ isJobActive });
    },
    { maxWait: 10_000, timeout: 15 * 60_000 },
  );
  return summary;
}

/**
 * Starts a periodic reconciliation loop (first run immediately). Never overlaps runs; errors are logged.
 * @returns {() => void} stop function
 */
export function startReconcileLoop({
  intervalMs = 60_000,
  isJobActive,
}: { intervalMs?: number; isJobActive?: IsJobActive } = {}): () => void {
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const summary = await runReconciliation({ isJobActive });
      if (!summary.skipped && (summary.interrupted || summary.lost || summary.orphansFound)) {
        console.log("Reconciler:", JSON.stringify(summary));
      }
    } catch (error) {
      console.error("Reconciler run failed:", error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
