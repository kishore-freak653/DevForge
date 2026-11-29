import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

export interface AuditEntry {
  userId: string;
  projectId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details?: Prisma.InputJsonValue;
}

/**
 * Records an audit log entry. Never throws: a failed audit write must not fail the request.
 */
export async function logAudit({ userId, projectId = null, action, entityType, entityId, details }: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: { userId, projectId, action, entityType, entityId, details },
    });
  } catch (error) {
    console.error("Unable to write audit log:", error);
  }
}
