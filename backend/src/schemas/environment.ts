import { z } from "zod";
import { hasAnyField } from "./common.js";

const name = z.string("Environment name is required").trim().min(1, "Environment name cannot be empty");
const autoDeploy = z.boolean("autoDeploy must be a boolean");

export const createEnvironmentSchema = z.object({
  name,
  autoDeploy: autoDeploy.optional(),
});

export const updateEnvironmentSchema = z
  .object({ name: name.optional(), autoDeploy: autoDeploy.optional() })
  .refine(hasAnyField, { message: "Provide at least one of: name, autoDeploy" });

export type CreateEnvironmentInput = z.infer<typeof createEnvironmentSchema>;
export type UpdateEnvironmentInput = z.infer<typeof updateEnvironmentSchema>;
