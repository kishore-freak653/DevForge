import type { Request, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { encrypt } from "../lib/crypto.js";
import { conflict, isUniqueViolation, notFound, send } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { getEnvironment, getProject } from "../middleware/loadProject.js";
import type { CreateVariableInput, UpdateVariableInput } from "../schemas/index.js";
import { param } from "./helpers.js";

const DUPLICATE_KEY = "A variable with this key already exists in this environment";

/** Never expose encryptedValue (the secret) in any response. */
const variableSelect = { id: true, key: true, environmentId: true, createdAt: true, updatedAt: true } as const;

function rethrowConflict(error: unknown): never {
  if (isUniqueViolation(error)) throw conflict(DUPLICATE_KEY);
  throw error;
}

export const createVariable = async (req: Request, res: Response) => {
  const project = getProject(res);
  const environment = getEnvironment(res);
  const { key, value } = getBody<CreateVariableInput>(res);

  const variable = await prisma.environmentVariable
    .create({
      data: { key, encryptedValue: encrypt(value), environmentId: environment.id },
      select: variableSelect,
    })
    .catch(rethrowConflict);

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "envVariable.create",
    entityType: "EnvironmentVariable",
    entityId: variable.id,
    details: { key: variable.key, environmentId: environment.id },
  });

  send(res, 201, { variable });
};

export const listVariables = async (_req: Request, res: Response) => {
  const variables = await prisma.environmentVariable.findMany({
    where: { environmentId: getEnvironment(res).id },
    select: variableSelect,
    orderBy: { key: "asc" },
  });
  send(res, 200, { variables });
};

export const updateVariable = async (req: Request, res: Response) => {
  const project = getProject(res);
  const environment = getEnvironment(res);
  const variableId = param(req.params, "variableId");
  const body = getBody<UpdateVariableInput>(res);

  const data: { key?: string; encryptedValue?: string } = {};
  const fields: string[] = [];
  if (body.key !== undefined) {
    data.key = body.key;
    fields.push("key");
  }
  if (body.value !== undefined) {
    data.encryptedValue = encrypt(body.value);
    fields.push("value");
  }

  const result = await prisma.environmentVariable
    .updateMany({ where: { id: variableId, environmentId: environment.id }, data })
    .catch(rethrowConflict);
  if (result.count === 0) throw notFound("Environment variable not found");

  const variable = await prisma.environmentVariable.findUnique({ where: { id: variableId }, select: variableSelect });

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "envVariable.update",
    entityType: "EnvironmentVariable",
    entityId: variableId,
    details: { environmentId: environment.id, key: variable?.key, fields },
  });

  send(res, 200, { variable });
};

export const deleteVariable = async (req: Request, res: Response) => {
  const project = getProject(res);
  const environment = getEnvironment(res);
  const variableId = param(req.params, "variableId");

  const result = await prisma.environmentVariable.deleteMany({
    where: { id: variableId, environmentId: environment.id },
  });
  if (result.count === 0) throw notFound("Environment variable not found");

  await logAudit({
    userId: req.userId!,
    projectId: project.id,
    action: "envVariable.delete",
    entityType: "EnvironmentVariable",
    entityId: variableId,
    details: { environmentId: environment.id },
  });

  send(res, 200, { deleted: true });
};
