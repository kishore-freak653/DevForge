import { z } from "zod";
import { hasAnyField } from "./common.js";

const requiredText = (field: string, max: number) =>
  z
    .string(`${field} must be a string`)
    .trim()
    .min(1, `${field} cannot be empty`)
    .max(max, `${field} must be at most ${max} characters`);

/** Optional; null or blank (after trim) -> null. */
const description = z
  .string("description must be a string")
  .trim()
  .max(500, "description must be at most 500 characters")
  .transform((v) => v || null)
  .nullable()
  .optional();

const name = requiredText("name", 100);
const githubOwner = requiredText("githubOwner", 100);
const githubRepository = requiredText("githubRepository", 100);
const githubBranch = requiredText("githubBranch", 255);

export const createProjectSchema = z.object({
  name,
  description,
  githubOwner,
  githubRepository,
  githubBranch: githubBranch.optional(),
});

export const updateProjectSchema = z
  .object({
    name: name.optional(),
    description,
    githubOwner: githubOwner.optional(),
    githubRepository: githubRepository.optional(),
    githubBranch: githubBranch.optional(),
  })
  .refine(hasAnyField, { message: "Provide at least one project field to update" });

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
