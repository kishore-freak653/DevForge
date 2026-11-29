import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { badRequest, conflict, isUniqueViolation, notFound, send } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { getProject, getService } from "../middleware/loadProject.js";
import type { CreateDependencyInput } from "../schemas/index.js";
import { param } from "./helpers.js";

export const createDependency = async (req: Request, res: Response) => {
  const project = getProject(res);
  const service = getService(res);
  const { dependsOnServiceId } = getBody<CreateDependencyInput>(res);

  if (service.id === dependsOnServiceId) {
    const message = "A service cannot depend on itself";
    throw badRequest(message, [{ path: "dependsOnServiceId", message }]);
  }

  // A dependency may only point to another service in the same project.
  const dependsOnService = await prisma.service.findFirst({
    where: { id: dependsOnServiceId, projectId: project.id },
    select: { id: true },
  });
  if (!dependsOnService) throw notFound("Dependency service not found in this project");

  const dependency = await prisma.serviceDependency
    .create({ data: { serviceId: service.id, dependsOnServiceId: dependsOnService.id } })
    .catch((error: unknown) => {
      if (isUniqueViolation(error)) throw conflict("This dependency already exists");
      throw error;
    });

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "dependency.create",
    entityType: "ServiceDependency",
    entityId: dependency.id,
    details: { serviceId: dependency.serviceId, dependsOnServiceId: dependency.dependsOnServiceId },
  });

  send(res, 201, { dependency });
};

export const listDependencies = async (_req: Request, res: Response) => {
  const dependencies = await prisma.serviceDependency.findMany({
    where: { serviceId: getService(res).id },
    include: {
      dependsOnService: { select: { id: true, name: true, imageName: true, containerPort: true } },
    },
  });
  send(res, 200, { dependencies });
};

export const deleteDependency = async (req: Request, res: Response) => {
  const project = getProject(res);
  const service = getService(res);
  const dependsOnServiceId = param(req.params, "dependsOnServiceId");

  const result = await prisma.serviceDependency.deleteMany({
    where: { serviceId: service.id, dependsOnServiceId },
  });
  if (result.count === 0) throw notFound("Dependency not found");

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "dependency.delete",
    entityType: "ServiceDependency",
    entityId: `${service.id}:${dependsOnServiceId}`,
    details: { serviceId: service.id, dependsOnServiceId },
  });

  send(res, 200, { deleted: true });
};
