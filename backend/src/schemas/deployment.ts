import { z } from "zod";
import { idSchema, limitQuery, optionalQueryString } from "./common.js";

/** Mirrors DEPLOYMENT_STATUSES in services/deploymentEvents (duplicated so schemas stay free of DB imports). */
export const DEPLOYMENT_STATUS_VALUES = [
  "QUEUED",
  "BUILDING",
  "DEPLOYING",
  "HEALTH_CHECK",
  "RUNNING",
  "FAILED",
  "STOPPED",
  "ROLLED_BACK",
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUS_VALUES)[number];

export const createDeploymentSchema = z.object({
  serviceId: idSchema,
  environmentId: idSchema,
  /** Optional, nullable, not trimmed (as before). Pass `imageTag ?? null` to createAndStartDeployment. */
  imageTag: z.string("imageTag must be a string").nullable().optional(),
});

/** limit: strict Number() semantics, integer >= 1, default 20, clamped to 100. */
export const listDeploymentsQuerySchema = z.object({
  serviceId: optionalQueryString,
  environmentId: optionalQueryString,
  status: z
    .enum(DEPLOYMENT_STATUS_VALUES, `status must be one of ${DEPLOYMENT_STATUS_VALUES.join(", ")}`)
    .optional(),
  limit: limitQuery({ defaultValue: 20, max: 100, parse: "number" }),
});

/** after: anything `new Date()` parses (ISO recommended) -> Date; absent -> undefined. */
export const deploymentEventsQuerySchema = z.object({
  after: z.unknown().transform((raw, ctx) => {
    if (raw === undefined) return undefined;
    const date = new Date(String(raw));
    if (Number.isNaN(date.getTime())) {
      ctx.addIssue({ code: "custom", message: "after must be an ISO date" });
      return z.NEVER;
    }
    return date;
  }).optional(),
});

export type CreateDeploymentInput = z.infer<typeof createDeploymentSchema>;
export type ListDeploymentsQuery = z.infer<typeof listDeploymentsQuerySchema>;
export type DeploymentEventsQuery = z.infer<typeof deploymentEventsQuerySchema>;
