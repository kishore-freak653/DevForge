import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { conflict, isUniqueViolation, send } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { getProject, getService } from "../middleware/loadProject.js";
import type { CreateServiceInput, UpdateServiceInput } from "../schemas/index.js";
import { compact } from "./helpers.js";

function rethrowConflict(error: unknown): never {
  if (isUniqueViolation(error, "domain")) throw conflict("Domain already in use");
  if (isUniqueViolation(error)) throw conflict("A service with this name already exists in this project");
  throw error;
}

export const createService = async (req: Request, res: Response) => {
  const project = getProject(res);
  const input = compact(getBody<CreateServiceInput>(res));

  const service = await prisma.service
    .create({ data: { ...input, name: input.name!, projectId: project.id } })
    .catch(rethrowConflict);

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "service.create",
    entityType: "Service",
    entityId: service.id,
    details: { name: service.name },
  });

  send(res, 201, { service });
};

export const listServices = async (_req: Request, res: Response) => {
  const services = await prisma.service.findMany({
    where: { projectId: getProject(res).id },
    orderBy: { createdAt: "asc" },
  });
  send(res, 200, { services });
};

export const getOneService = (_req: Request, res: Response) => {
  send(res, 200, { service: getService(res) });
};

export const updateService = async (req: Request, res: Response) => {
  const project = getProject(res);
  const current = getService(res);
  const data = compact(getBody<UpdateServiceInput>(res));

  const service = await prisma.service.update({ where: { id: current.id }, data }).catch(rethrowConflict);

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "service.update",
    entityType: "Service",
    entityId: current.id,
    details: { fields: Object.keys(data) },
  });

  send(res, 200, { service });
};

export const deleteService = async (req: Request, res: Response) => {
  const project = getProject(res);
  const service = getService(res);

  await prisma.service.delete({ where: { id: service.id } });

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "service.delete",
    entityType: "Service",
    entityId: service.id,
  });

  send(res, 200, { deleted: true });
};
