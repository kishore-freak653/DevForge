import { z } from "zod";
import { limitQuery, optionalQueryString } from "./common.js";

/** limit: parseInt semantics, >= 1, default 50, clamped to 200. cursor: non-empty string, otherwise ignored. */
export const auditQuerySchema = z.object({
  limit: limitQuery({ defaultValue: 50, max: 200, parse: "parseInt" }),
  cursor: optionalQueryString,
});

export type AuditQuery = z.infer<typeof auditQuerySchema>;
