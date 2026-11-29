import { z } from "zod";
import { hasAnyField } from "./common.js";

export const VARIABLE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const key = z
  .string("Variable key is required")
  .trim()
  .min(1, "Variable key is required")
  .regex(VARIABLE_KEY_PATTERN, "Variable key may only use letters, numbers, and underscores");
const value = z.string("Variable value must be a string");

/** value may be "" (as before); it is not trimmed. */
export const createVariableSchema = z.object({ key, value });

export const updateVariableSchema = z
  .object({ key: key.optional(), value: value.optional() })
  .refine(hasAnyField, { message: "Provide a key or value to update" });

export type CreateVariableInput = z.infer<typeof createVariableSchema>;
export type UpdateVariableInput = z.infer<typeof updateVariableSchema>;
