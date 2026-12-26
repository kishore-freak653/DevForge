import type { Deployment, Prisma, Project } from "@prisma/client";
import { prisma, type DbClient } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { errorMessage } from "../lib/errorInfo.js";
import { normalizeBuildArgs } from "./builder.js";
import { deploymentLockKey, enqueueDeployment } from "../lib/queue.js";
import { ACTIVE_STATUSES, EVENT_TYPES, recordEvent, setStatus } from "./deploymentEvents.js";

export type DeploymentTrigger = "MANUAL" | "WEBHOOK" | "ROLLBACK";

/** Commit info as callers pass it (GitHub lookup, webhook payload, previous deployment). */
export interface CommitInput {
  sha?: unknown;
  message?: unknown;
  branch?: string | null;
}

/** Validated commit stored on the deployment and in its configSnapshot. */
export type NormalizedCommit = {
  sha: string;
  message: string | null;
  branch: string | null;
};

export interface CreateDeploymentParams {
  userId: string;
  projectId: string;
  serviceId: string;
  environmentId: string;
  imageTag?: string | null;
  trigger?: DeploymentTrigger;
  commit?: CommitInput | null;
  rolledBackFromId?: string | null;
}

/** Error carrying an HTTP status (and extra fields such as activeDeploymentId) for the controllers. */
export interface DeploymentHttpError extends Error {
  status: number;
  [extra: string]: unknown;
}

const COMMIT_LOOKUP_TIMEOUT_MS = 5_000;
const TRIGGERS: readonly DeploymentTrigger[] = Object.freeze<DeploymentTrigger[]>(["MANUAL", "WEBHOOK", "ROLLBACK"]);
const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;
const MAX_COMMIT_MESSAGE = 1000;

export const deploymentInclude = {
  service: { select: { id: true, name: true } },
  environment: { select: { id: true, name: true } },
} satisfies Prisma.DeploymentInclude;

function httpError(status: number, message: string, extra: Record<string, unknown> = {}): DeploymentHttpError {
  // status is assigned on the next line; extra fields are copied right after.
  const error = new Error(message) as DeploymentHttpError;
  error.status = status;
  Object.assign(error, extra);
  return error;
}

/** configSnapshot as an object (it is always written as one), or null for any other JSON value. */
function snapshotObject(value: Prisma.JsonValue | null): Prisma.JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Returns the newest in-progress deployment for a service+environment, if any.
 * Orphans (active status but no live job/worker) are cleaned up by the reconciler, not here.
 * `client` may be the prisma client or a transaction client.
 */
export async function findActiveDeployment(
  serviceId: string,
  environmentId: string,
  client: DbClient = prisma,
): Promise<Deployment | null> {
  return client.deployment.findFirst({
    where: { serviceId, environmentId, status: { in: [...ACTIVE_STATUSES] } },
    orderBy: { createdAt: "desc" },
  });
}

function normalizeCommit(commit: CommitInput | null | undefined, branch?: string | null): NormalizedCommit | null {
  if (!commit || typeof commit !== "object") return null;
  if (typeof commit.sha !== "string" || !SHA_PATTERN.test(commit.sha)) return null;
  const message = typeof commit.message === "string" ? commit.message.slice(0, MAX_COMMIT_MESSAGE) : null;
  return { sha: commit.sha.toLowerCase(), message, branch: commit.branch ?? branch ?? null };
}

async function lookupLatestCommit(userId: string, project: Project): Promise<NormalizedCommit | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const { getLatestCommit } = await import("./github.js");
    if (typeof getLatestCommit !== "function") return null;
    const commit = await Promise.race([
      getLatestCommit(userId, project.githubOwner, project.githubRepository, project.githubBranch),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), COMMIT_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return normalizeCommit(commit, project.githubBranch);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates a QUEUED deployment and enqueues it for a worker (durable pg-boss queue).
 * Throws Error with .status (400/404/409; .activeDeploymentId on 409; 503 when the job could not
 * be queued, in which case the deployment is marked FAILED).
 *
 */
export async function createAndStartDeployment({
  userId,
  projectId,
  serviceId,
  environmentId,
  imageTag,
  trigger = "MANUAL",
  commit = null,
  rolledBackFromId = null,
}: CreateDeploymentParams) {
  if (typeof projectId !== "string" || !projectId) throw httpError(400, "projectId is required");
  if (typeof serviceId !== "string" || !serviceId) throw httpError(400, "serviceId is required");
  if (typeof environmentId !== "string" || !environmentId) throw httpError(400, "environmentId is required");
  if (imageTag !== undefined && imageTag !== null && typeof imageTag !== "string") {
    throw httpError(400, "imageTag must be a string");
  }
  if (!TRIGGERS.includes(trigger)) throw httpError(400, `trigger must be one of ${TRIGGERS.join(", ")}`);

  const project = await prisma.project.findUnique({ where: { id: projectId } });
  if (!project || project.userId !== userId) throw httpError(404, "Project not found");

  const [service, environment] = await Promise.all([
    prisma.service.findFirst({ where: { id: serviceId, projectId } }),
    prisma.environment.findFirst({
      where: { id: environmentId, projectId },
      include: { environmentVariables: { select: { key: true }, orderBy: { key: "asc" } } },
    }),
  ]);
  if (!service) throw httpError(404, "Service not found");
  if (!environment) throw httpError(404, "Environment not found");

  let target: Deployment | null = null;
  if (rolledBackFromId) {
    target = await prisma.deployment.findFirst({
      where: { id: rolledBackFromId, projectId, serviceId, environmentId },
    });
    if (!target) throw httpError(404, "Deployment to roll back to not found");
  }

  const isRepo = service.sourceType === "REPO";
  let resolvedImage: string | null = imageTag?.trim() || null;
  if (target) {
    // snapshot.image is written by this function as a string (or null).
    resolvedImage ||= target.imageTag || (snapshotObject(target.configSnapshot)?.image as string | null | undefined) || null;
    if (!resolvedImage) throw httpError(400, "Target deployment has no image to roll back to");
  } else if (isRepo) {
    // REPO services build their image in the engine; an explicit imageTag is ignored.
    resolvedImage = null;
  } else {
    resolvedImage ||= service.imageName || null;
    if (!resolvedImage) throw httpError(400, "Service has no imageName; provide imageTag");
  }

  let resolvedCommit = normalizeCommit(commit, project.githubBranch);
  if (!resolvedCommit && target?.commitSha) {
    resolvedCommit = normalizeCommit({ sha: target.commitSha, message: target.commitMessage }, project.githubBranch);
  }
  if (!resolvedCommit && isRepo && !target) {
    resolvedCommit = await lookupLatestCommit(userId, project);
  }

  // Env var KEYS only: values are never stored in the snapshot.
  const liveServiceSnapshot = {
    id: service.id,
    name: service.name,
    sourceType: service.sourceType,
    imageName: service.imageName,
    containerPort: service.containerPort,
    replicas: service.replicas,
    deploymentStrategy: service.deploymentStrategy,
    healthCheckEnabled: service.healthCheckEnabled,
    healthCheckPath: service.healthCheckPath,
    dockerfilePath: service.dockerfilePath,
    buildContext: service.buildContext,
    buildArgs: normalizeBuildArgs(service.buildArgs),
    domain: service.domain,
  };
  const configSnapshot: Prisma.InputJsonObject = target
    ? {
        // Spread exactly as before; the stored snapshot is always a JSON object.
        ...((target.configSnapshot ?? {}) as Prisma.JsonObject),
        image: resolvedImage,
        commit: resolvedCommit,
        rollback: { fromDeploymentId: target.id, requestedAt: new Date().toISOString() },
      }
    : {
        service: liveServiceSnapshot,
        environment: { id: environment.id, name: environment.name },
        envVarKeys: environment.environmentVariables.map((v) => v.key),
        image: resolvedImage,
        sourceType: service.sourceType,
        commit: resolvedCommit,
        trigger,
        createdAt: new Date().toISOString(),
      };

  // Cross-process lock: serialises check-then-create per service+environment for every API
  // process. Transaction-scoped, so it is released on commit/rollback (or if the connection dies).
  const lockKey = deploymentLockKey(service.id, environment.id);
  const deployment = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const active = await findActiveDeployment(service.id, environment.id, tx);
      if (active) {
        throw httpError(409, "A deployment is already in progress for this service and environment", {
          activeDeploymentId: active.id,
        });
      }
      return tx.deployment.create({
        data: {
          status: "QUEUED",
          imageTag: resolvedImage,
          trigger,
          commitSha: resolvedCommit?.sha ?? null,
          commitMessage: resolvedCommit?.message ?? null,
          configSnapshot,
          projectId,
          serviceId: service.id,
          environmentId: environment.id,
          rolledBackFromId: target?.id ?? null,
        },
        include: deploymentInclude,
      });
    },
    { maxWait: 10_000, timeout: 15_000 },
  );

  await recordEvent(
    deployment.id,
    EVENT_TYPES.STATUS_CHANGE,
    target
      ? `Rollback to deployment ${target.id} queued`
      : `Deployment queued (${trigger.toLowerCase()}${resolvedCommit ? `, commit ${resolvedCommit.sha.slice(0, 7)}` : ""})`,
    { status: "QUEUED", trigger },
  );

  // Enqueue only after commit so the worker always finds the row.
  try {
    await enqueueDeployment(deployment.id);
  } catch (error) {
    console.error(`Unable to queue deployment ${deployment.id}:`, error);
    await recordEvent(deployment.id, EVENT_TYPES.ERROR, "Unable to queue deployment", {
      error: String(errorMessage(error)).slice(0, 500),
    });
    try {
      await setStatus(deployment.id, "FAILED", "Unable to queue deployment");
    } catch (statusError) {
      console.error("Unable to mark deployment failed:", statusError);
    }
    throw httpError(503, "Unable to queue deployment", { deploymentId: deployment.id });
  }

  await logAudit({
    userId,
    projectId,
    action: target ? "DEPLOYMENT_ROLLBACK" : "DEPLOYMENT_CREATED",
    entityType: "Deployment",
    entityId: deployment.id,
    details: {
      serviceId,
      environmentId,
      imageTag: resolvedImage,
      trigger,
      commit: resolvedCommit?.sha ?? null,
      ...(target ? { rolledBackFromId: target.id } : {}),
    },
  });

  return { deployment };
}
