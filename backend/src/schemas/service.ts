import { z } from "zod";
import { BUILD_ARG_NAME_PATTERN, isSafeBuildArgName, normalizeRelativePath } from "../services/builder.js";
import { hasAnyField } from "./common.js";

export const SOURCE_TYPES = ["IMAGE", "REPO"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// eslint-disable-next-line no-control-regex
export const HEALTH_PATH_PATTERN = /^\/(?!\/)[^\s\x00-\x1f\\]*$/;

const PORT_MESSAGE = "Container port must be an integer from 1 to 65535";
const REPLICAS_MESSAGE = "Replicas must be a positive integer";

const name = z.string("Service name is required").trim().min(1, "Service name cannot be empty");

/** string (trimmed; blank -> null) or null. */
const imageName = z
  .string("imageName must be a string or null")
  .trim()
  .transform((v) => v || null)
  .nullable();

const containerPort = z.int(PORT_MESSAGE).min(1, PORT_MESSAGE).max(65535, PORT_MESSAGE).nullable();
const replicas = z.int(REPLICAS_MESSAGE).min(1, REPLICAS_MESSAGE);
const deploymentStrategy = z
  .string("Deployment strategy cannot be empty")
  .trim()
  .min(1, "Deployment strategy cannot be empty");
const healthCheckEnabled = z.boolean("healthCheckEnabled must be true or false");
const buildArgs = z
  .record(
    z.string().regex(BUILD_ARG_NAME_PATTERN, "Build argument names must be valid Docker argument names"),
    z
      .string()
      .max(4096, "Build argument values must be 4096 characters or fewer")
      .refine((value) => !/[\x00-\x1f\x7f]/.test(value), "Build argument values cannot contain control characters"),
  )
  .refine((args) => Object.keys(args).length <= 32, "At most 32 Docker build arguments are allowed")
  .refine(
    (args) => Object.keys(args).every(isSafeBuildArgName),
    "Build argument names must not identify secrets; use runtime environment variables for secrets",
  );

/** Case-insensitive, trimmed -> "IMAGE" | "REPO". */
const sourceType = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
  z.enum(SOURCE_TYPES, "sourceType must be IMAGE or REPO"),
);

/** Repo-relative path via builder.normalizeRelativePath (no "..", no absolute/drive/backslash/control chars, <= 255). */
const relativePath = (label: string, { file }: { file: boolean }) =>
  z.unknown().transform((raw, ctx): string => {
    const normalized = normalizeRelativePath(raw);
    if (normalized === null) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must be a relative path inside the repository (no "..", max 255 chars)`,
      });
      return z.NEVER;
    }
    if (file && normalized === ".") {
      ctx.addIssue({ code: "custom", message: `${label} must point to a file` });
      return z.NEVER;
    }
    return normalized;
  });

const HEALTH_PATH_MESSAGE = 'healthCheckPath must start with "/" (max 255 chars, no spaces)';
const healthCheckPath = z
  .string(HEALTH_PATH_MESSAGE)
  .trim()
  .min(1, HEALTH_PATH_MESSAGE)
  .max(255, HEALTH_PATH_MESSAGE)
  .regex(HEALTH_PATH_PATTERN, HEALTH_PATH_MESSAGE);

/** null or blank -> null (clears); otherwise trimmed, lowercased, trailing dot stripped, valid hostname. */
const domain = z.unknown().transform((raw, ctx): string | null => {
  if (raw === null || (typeof raw === "string" && !raw.trim())) return null;
  if (typeof raw !== "string") {
    ctx.addIssue({ code: "custom", message: "domain must be a hostname or null" });
    return z.NEVER;
  }
  const value = raw.trim().toLowerCase().replace(/\.$/, "");
  if (value.length > 253 || !DOMAIN_PATTERN.test(value)) {
    ctx.addIssue({ code: "custom", message: "domain must be a valid hostname (e.g. app.example.com)" });
    return z.NEVER;
  }
  return value;
});

const buildFields = {
  sourceType: sourceType.optional(),
  dockerfilePath: relativePath("dockerfilePath", { file: true }).optional(),
  buildContext: relativePath("buildContext", { file: false }).optional(),
  buildArgs: buildArgs.optional(),
  healthCheckPath: healthCheckPath.optional(),
  domain: domain.optional(),
};

/**
 * Create. Differences from the old controller (deliberately stricter/consistent with update):
 * non-string imageName / deploymentStrategy are rejected instead of silently ignored, and containerPort
 * may be null. A blank deploymentStrategy is still ignored (-> undefined, DB default "ROLLING").
 */
export const createServiceSchema = z.object({
  name,
  imageName: imageName.optional().transform((v) => v ?? null),
  containerPort: containerPort.optional(),
  replicas: replicas.optional(),
  deploymentStrategy: z
    .string("deploymentStrategy must be a string")
    .trim()
    .transform((v) => v || undefined)
    .optional(),
  healthCheckEnabled: healthCheckEnabled.optional(),
  ...buildFields,
});

export const updateServiceSchema = z
  .object({
    name: name.optional(),
    imageName: imageName.optional(),
    containerPort: containerPort.optional(),
    replicas: replicas.optional(),
    deploymentStrategy: deploymentStrategy.optional(),
    healthCheckEnabled: healthCheckEnabled.optional(),
    ...buildFields,
  })
  .refine(hasAnyField, { message: "Provide at least one service field to update" });

export type CreateServiceInput = z.infer<typeof createServiceSchema>;
export type UpdateServiceInput = z.infer<typeof updateServiceSchema>;
