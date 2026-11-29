import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { conflict, isUniqueViolation, send } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { getEnvironment, getProject } from "../middleware/loadProject.js";
import type { CreateEnvironmentInput, UpdateEnvironmentInput } from "../schemas/index.js";
import { compact } from "./helpers.js";

const DUPLICATE_NAME = "An environment with this name already exists in this project";

function rethrowConflict(error: unknown): never {
  if (isUniqueViolation(error)) throw conflict(DUPLICATE_NAME);
  throw error;
}

export const createEnvironment = async (req: Request, res: Response) => {
  const project = getProject(res);
  const { name, autoDeploy } = getBody<CreateEnvironmentInput>(res);

  const environment = await prisma.environment
    .create({ data: { name, projectId: project.id, ...(autoDeploy !== undefined ? { autoDeploy } : {}) } })
    .catch(rethrowConflict);

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "environment.create",
    entityType: "Environment",
    entityId: environment.id,
    details: { name: environment.name, autoDeploy: environment.autoDeploy },
  });

  send(res, 201, { environment });
};

export const listEnvironments = async (_req: Request, res: Response) => {
  const environments = await prisma.environment.findMany({
    where: { projectId: getProject(res).id },
    orderBy: { createdAt: "asc" },
  });
  send(res, 200, { environments });
};

export const getOneEnvironment = (_req: Request, res: Response) => {
  send(res, 200, { environment: getEnvironment(res) });
};

export const updateEnvironment = async (req: Request, res: Response) => {
  const project = getProject(res);
  const current = getEnvironment(res);
  const data = compact(getBody<UpdateEnvironmentInput>(res));

  const environment = await prisma.environment
    .update({ where: { id: current.id }, data })
    .catch(rethrowConflict);

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "environment.update",
    entityType: "Environment",
    entityId: current.id,
    details: data,
  });

  send(res, 200, { environment });
};

export const deleteEnvironment = async (req: Request, res: Response) => {
  const project = getProject(res);
  const environment = getEnvironment(res);

  await prisma.environment.delete({ where: { id: environment.id } });

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "environment.delete",
    entityType: "Environment",
    entityId: environment.id,
  });

  send(res, 200, { deleted: true });
};
