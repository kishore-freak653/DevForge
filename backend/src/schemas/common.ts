import { z } from "zod";

/** Path/body id: non-empty string, at most 64 chars (Prisma ids are uuids, but the format is not enforced). */
export const idSchema = z.string("Required").min(1, "Required").max(64, "Must be at most 64 characters");

export const projectParamsSchema = z.object({ projectId: idSchema });
export const environmentParamsSchema = projectParamsSchema.extend({ environmentId: idSchema });
export const variableParamsSchema = environmentParamsSchema.extend({ variableId: idSchema });
export const serviceParamsSchema = projectParamsSchema.extend({ serviceId: idSchema });
export const dependencyParamsSchema = serviceParamsSchema.extend({ dependsOnServiceId: idSchema });
export const deploymentParamsSchema = projectParamsSchema.extend({ deploymentId: idSchema });
export const sessionParamsSchema = z.object({ id: idSchema });

export type ProjectParams = z.infer<typeof projectParamsSchema>;
export type EnvironmentParams = z.infer<typeof environmentParamsSchema>;
export type VariableParams = z.infer<typeof variableParamsSchema>;
export type ServiceParams = z.infer<typeof serviceParamsSchema>;
export type DependencyParams = z.infer<typeof dependencyParamsSchema>;
export type DeploymentParams = z.infer<typeof deploymentParamsSchema>;
export type SessionParams = z.infer<typeof sessionParamsSchema>;

/** Refinement for PATCH bodies: at least one field (after transforms) must be present. */
export const hasAnyField = (value: Record<string, unknown>) => Object.values(value).some((v) => v !== undefined);

/** Query value used only when it is a non-empty string (arrays/empty values are ignored, as before). */
export const optionalQueryString = z
  .unknown()
  .transform((v) => (typeof v === "string" && v ? v : undefined))
  .optional();

/**
 * Query `limit`: absent -> default; otherwise parsed (strict Number(), or parseInt), must be an integer >= 1,
 * then clamped to `max` (the old controllers clamped large values instead of rejecting them).
 */
export function limitQuery({ defaultValue, max, parse }: { defaultValue: number; max: number; parse: "number" | "parseInt" }) {
  // .default() short-circuits a missing key (a bare transform would make the key required in zod 4).
  return z.unknown().transform((raw, ctx) => {
    const n = parse === "number" ? Number(raw) : Number.parseInt(String(raw), 10);
    if (!Number.isInteger(n) || n < 1) {
      ctx.addIssue({ code: "custom", message: "limit must be a positive integer" });
      return z.NEVER;
    }
    return Math.min(n, max);
  }).default(defaultValue);
}
