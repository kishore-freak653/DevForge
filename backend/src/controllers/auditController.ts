import type { Request, Response } from "express";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { send } from "../lib/http.js";
import { getQuery } from "../middleware/validate.js";
import { getProject } from "../middleware/loadProject.js";
import type { AuditQuery } from "../schemas/index.js";

const auditSelect = {
  id: true,
  action: true,
  entityType: true,
  entityId: true,
  details: true,
  userId: true,
  projectId: true,
  createdAt: true,
} as const;

/** Keyset pagination, newest first. nextCursor is the last returned id, or null when there are no more rows. */
async function listAuditLogs(where: Prisma.AuditLogWhereInput, { limit, cursor }: AuditQuery) {
  const rows = await prisma.auditLog.findMany({
    where,
    select: auditSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const auditLogs = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor: string | null = hasMore ? auditLogs[auditLogs.length - 1]!.id : null;
  return { auditLogs, nextCursor };
}

export const getMyAuditLogs = async (req: Request, res: Response) => {
  send(res, 200, await listAuditLogs({ userId: req.userId! }, getQuery<AuditQuery>(res)));
};

export const getProjectAuditLogs = async (_req: Request, res: Response) => {
  send(res, 200, await listAuditLogs({ projectId: getProject(res).id }, getQuery<AuditQuery>(res)));
};
