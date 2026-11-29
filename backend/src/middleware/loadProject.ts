import type { RequestHandler, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { notFound, unauthorized } from "../lib/http.js";

type ProjectRow = NonNullable<Awaited<ReturnType<typeof prisma.project.findUnique>>>;
type EnvironmentRow = NonNullable<Awaited<ReturnType<typeof prisma.environment.findUnique>>>;
type ServiceRow = NonNullable<Awaited<ReturnType<typeof prisma.service.findUnique>>>;

export type LoadedProject = ProjectRow;
export type LoadedEnvironment = EnvironmentRow;
export type LoadedService = ServiceRow;

const MAX_ID_LENGTH = 64;
const validId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;

/**
 * Requires authMiddleware first. Loads the project named by req.params.projectId owned by req.userId into
 * res.locals.project, else 404 "Project not found" (also for ids that cannot exist).
 */
export const loadProject: RequestHandler = async (req, res, next) => {
  if (!req.userId) throw unauthorized();
  const { projectId } = req.params as Record<string, string | undefined>;
  if (!validId(projectId)) throw notFound("Project not found");
  const project = await prisma.project.findFirst({ where: { id: projectId, userId: req.userId } });
  if (!project) throw notFound("Project not found");
  res.locals.project = project;
  next();
};

/** Requires loadProject first. Loads req.params.environmentId within that project into res.locals.environment. */
export const loadEnvironment: RequestHandler = async (req, res, next) => {
  const project = getProject(res);
  const { environmentId } = req.params as Record<string, string | undefined>;
  if (!validId(environmentId)) throw notFound("Environment not found");
  const environment = await prisma.environment.findFirst({ where: { id: environmentId, projectId: project.id } });
  if (!environment) throw notFound("Environment not found");
  res.locals.environment = environment;
  next();
};

/** Requires loadProject first. Loads req.params.serviceId within that project into res.locals.service. */
export const loadService: RequestHandler = async (req, res, next) => {
  const project = getProject(res);
  const { serviceId } = req.params as Record<string, string | undefined>;
  if (!validId(serviceId)) throw notFound("Service not found");
  const service = await prisma.service.findFirst({ where: { id: serviceId, projectId: project.id } });
  if (!service) throw notFound("Service not found");
  res.locals.service = service;
  next();
};

function required<T>(res: Response, key: string, middleware: string): T {
  const value = res.locals[key] as T | undefined;
  if (!value) throw new Error(`res.locals.${key} missing: mount ${middleware} before this handler`);
  return value;
}

export const getProject = (res: Response): LoadedProject => required(res, "project", "loadProject");
export const getEnvironment = (res: Response): LoadedEnvironment => required(res, "environment", "loadEnvironment");
export const getService = (res: Response): LoadedService => required(res, "service", "loadService");
