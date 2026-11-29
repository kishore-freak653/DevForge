import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { send } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { getProject } from "../middleware/loadProject.js";
import type { CreateProjectInput, UpdateProjectInput } from "../schemas/index.js";
import { compact } from "./helpers.js";

/** Project as returned to clients: never includes webhookSecret (even encrypted). */
export function toPublicProject<T extends { webhookSecret?: unknown }>(project: T): Omit<T, "webhookSecret"> {
  const { webhookSecret: _secret, ...rest } = project;
  return rest;
}

// Core operations (shared by the v2 handlers below and the legacy /api/project CRUD aliases).

export async function createProjectFor(userId: string, input: CreateProjectInput) {
  const project = await prisma.project.create({ data: { ...compact(input), userId } as CreateProjectInput & { userId: string } });
  await logAudit({
    userId,
    projectId: project.id,
    action: "project.create",
    entityType: "Project",
    entityId: project.id,
    details: { name: project.name },
  });
  return toPublicProject(project);
}

export async function listProjectsFor(userId: string) {
  const projects = await prisma.project.findMany({ where: { userId }, orderBy: { createdAt: "desc" } });
  return projects.map(toPublicProject);
}

export async function updateProjectFor(userId: string, projectId: string, input: UpdateProjectInput) {
  const data = compact(input);
  const project = await prisma.project.update({ where: { id: projectId }, data });
  await logAudit({
    userId,
    projectId,
    action: "project.update",
    entityType: "Project",
    entityId: projectId,
    details: { fields: Object.keys(data) },
  });
  return toPublicProject(project);
}

export async function deleteProjectFor(userId: string, projectId: string) {
  await prisma.project.delete({ where: { id: projectId } });
  // projectId is left null: the project row is gone, and its audit rows cascade with it.
  await logAudit({
    userId,
    projectId: null,
    action: "project.delete",
    entityType: "Project",
    entityId: projectId,
  });
}

// Handlers. Routes: authMiddleware -> [loadProject] -> [validate] -> handler.

export const createProject = async (req: Request, res: Response) => {
  const project = await createProjectFor(req.userId!, getBody<CreateProjectInput>(res));
  send(res, 201, { project });
};

export const listProjects = async (req: Request, res: Response) => {
  const projects = await listProjectsFor(req.userId!);
  send(res, 200, { projects });
};

export const getOneProject = (_req: Request, res: Response) => {
  send(res, 200, { project: toPublicProject(getProject(res)) });
};

export const updateProject = async (req: Request, res: Response) => {
  const project = await updateProjectFor(req.userId!, getProject(res).id, getBody<UpdateProjectInput>(res));
  send(res, 200, { project });
};

export const deleteProject = async (req: Request, res: Response) => {
  await deleteProjectFor(req.userId!, getProject(res).id);
  send(res, 200, { deleted: true });
};
