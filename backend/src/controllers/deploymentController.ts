import type { Prisma } from "@prisma/client";
import type { RequestHandler } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { HttpError, badRequest, conflict, notFound } from "../lib/http.js";
import { requireUserId } from "../middleware/auth.middleware.js";
import { getProject } from "../middleware/loadProject.js";
import { getBody, getQuery } from "../middleware/validate.js";
import type { CreateDeploymentInput, DeploymentEventsQuery, ListDeploymentsQuery } from "../schemas/deployment.js";
import { stopDeployment } from "../services/deployer.js";
import { ACTIVE_STATUSES, subscribe, type DeploymentEventListener } from "../services/deploymentEvents.js";
import {
  createAndStartDeployment,
  deploymentInclude,
  type CreateDeploymentParams,
  type DeploymentHttpError,
} from "../services/deploymentService.js";

const HEARTBEAT_MS = 15_000;
const MAX_ID_LENGTH = 64;
const DEPLOYMENT_NOT_FOUND = "Deployment not found";

/** req.params.deploymentId, or 404 for values that cannot be an id. */
function deploymentIdParam(params: unknown): string {
  const id = (params as Record<string, string | undefined>).deploymentId;
  if (typeof id !== "string" || !id || id.length > MAX_ID_LENGTH) throw notFound(DEPLOYMENT_NOT_FOUND);
  return id;
}

/** The deployment named in the path, within the project loaded by loadProject (else 404). */
async function findProjectDeployment(projectId: string, params: unknown) {
  const deployment = await prisma.deployment.findFirst({
    where: { id: deploymentIdParam(params), projectId },
    include: deploymentInclude,
  });
  if (!deployment) throw notFound(DEPLOYMENT_NOT_FOUND);
  return deployment;
}

const isDeploymentHttpError = (error: unknown): error is DeploymentHttpError =>
  error instanceof Error && typeof (error as { status?: unknown }).status === "number";

/**
 * createAndStartDeployment with its errors mapped to HttpError: client errors and 503 (row exists, now
 * FAILED, but could not be queued) keep their status, message and activeDeploymentId / deploymentId.
 * Anything else becomes a 500 with `fallback`.
 */
async function startDeployment(params: CreateDeploymentParams, fallback: string) {
  try {
    return await createAndStartDeployment(params);
  } catch (error) {
    if (isDeploymentHttpError(error) && (error.status < 500 || error.status === 503)) {
      const extra: Record<string, unknown> = {};
      if (error.activeDeploymentId) extra.activeDeploymentId = error.activeDeploymentId;
      if (error.deploymentId) extra.deploymentId = error.deploymentId;
      throw new HttpError(error.status, error.message, { extra, cause: error });
    }
    throw new HttpError(500, fallback, { cause: error });
  }
}

/** POST /:projectId/deployments -> 202 { success, deployment } */
export const createDeployment: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const project = getProject(res);
  const { serviceId, environmentId, imageTag } = getBody<CreateDeploymentInput>(res);

  const { deployment } = await startDeployment(
    { userId, projectId: project.id, serviceId, environmentId, imageTag: imageTag ?? null, trigger: "MANUAL" },
    "Unable to create deployment",
  );
  res.status(202).json({ success: true, deployment });
};

/** GET /:projectId/deployments?serviceId&environmentId&status&limit -> { success, deployments } */
export const getDeployments: RequestHandler = async (_req, res) => {
  const project = getProject(res);
  const { serviceId, environmentId, status, limit } = getQuery<ListDeploymentsQuery>(res);

  const where: Prisma.DeploymentWhereInput = { projectId: project.id };
  if (serviceId) where.serviceId = serviceId;
  if (environmentId) where.environmentId = environmentId;
  if (status) where.status = status;

  const deployments = await prisma.deployment.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: limit,
    include: deploymentInclude,
  });
  res.status(200).json({ success: true, deployments });
};

/** GET /:projectId/deployments/:deploymentId -> { success, deployment } (with events) */
export const getOneDeployment: RequestHandler = async (req, res) => {
  const project = getProject(res);
  const deployment = await prisma.deployment.findFirst({
    where: { id: deploymentIdParam(req.params), projectId: project.id },
    include: {
      ...deploymentInclude,
      events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  if (!deployment) throw notFound(DEPLOYMENT_NOT_FOUND);
  res.status(200).json({ success: true, deployment });
};

/** GET /:projectId/deployments/:deploymentId/events?after=ISO -> { success, status, events } */
export const getDeploymentEvents: RequestHandler = async (req, res) => {
  const project = getProject(res);
  const { after } = getQuery<DeploymentEventsQuery>(res);
  const deployment = await findProjectDeployment(project.id, req.params);

  const events = await prisma.deploymentEvent.findMany({
    where: {
      deploymentId: deployment.id,
      ...(after ? { createdAt: { gt: after } } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 1000,
  });
  res.status(200).json({ success: true, status: deployment.status, events });
};

/**
 * GET /:projectId/deployments/:deploymentId/stream (SSE). Errors before the stream starts go through the
 * error handler as JSON; after that nothing throws (the handler forwards when headers were already sent).
 */
export const streamDeploymentEvents: RequestHandler = async (req, res) => {
  const project = getProject(res);
  const deployment = await findProjectDeployment(project.id, req.params);

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: NodeJS.Timeout | undefined;
  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe?.();
  }
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  const write = (chunk: string) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
    } catch (error) {
      console.warn("SSE write failed:", error);
      cleanup();
    }
  };

  const send: DeploymentEventListener = (event) => {
    write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  write(`event: ready\ndata: ${JSON.stringify({ deploymentId: deployment.id, status: deployment.status })}\n\n`);

  if (closed) return;
  unsubscribe = subscribe(deployment.id, send);
  heartbeat = setInterval(() => write(`: heartbeat ${Date.now()}\n\n`), HEARTBEAT_MS);
};

/** Image a rollback should redeploy: the target's tag, else the image in its config snapshot. */
function rollbackImage(target: { imageTag: string | null; configSnapshot: Prisma.JsonValue | null }): string | null {
  if (target.imageTag) return target.imageTag;
  const snapshot = target.configSnapshot;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const image = (snapshot as Prisma.JsonObject).image;
    if (typeof image === "string" && image) return image;
  }
  return null;
}

/** POST /:projectId/deployments/:deploymentId/rollback -> 202 { success, deployment } */
export const rollbackDeployment: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const project = getProject(res);

  const target = await prisma.deployment.findFirst({
    where: { id: deploymentIdParam(req.params), projectId: project.id },
  });
  if (!target) throw notFound(DEPLOYMENT_NOT_FOUND);
  if (ACTIVE_STATUSES.includes(target.status) || target.status === "FAILED") {
    throw badRequest(`Cannot roll back to a deployment with status ${target.status}`);
  }

  const { deployment } = await startDeployment(
    {
      userId,
      projectId: project.id,
      serviceId: target.serviceId,
      environmentId: target.environmentId,
      imageTag: rollbackImage(target),
      trigger: "ROLLBACK",
      commit: target.commitSha ? { sha: target.commitSha, message: target.commitMessage } : null,
      rolledBackFromId: target.id,
    },
    "Unable to roll back deployment",
  );
  res.status(202).json({ success: true, deployment });
};

/** POST /:projectId/deployments/:deploymentId/stop -> { success, deployment } (409 if already finished). */
export const stopDeploymentHandler: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const project = getProject(res);
  const deployment = await findProjectDeployment(project.id, req.params);

  if (deployment.status !== "RUNNING" && !ACTIVE_STATUSES.includes(deployment.status)) {
    throw conflict(`Deployment is already ${deployment.status}`);
  }

  await stopDeployment(deployment.id);

  await logAudit({
    userId,
    projectId: project.id,
    action: "DEPLOYMENT_STOPPED",
    entityType: "Deployment",
    entityId: deployment.id,
    details: { previousStatus: deployment.status },
  });

  const updated = await prisma.deployment.findUnique({ where: { id: deployment.id }, include: deploymentInclude });
  res.status(200).json({ success: true, deployment: updated });
};
