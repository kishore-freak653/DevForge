import type { RequestHandler, Response } from "express";
import type { z } from "zod";
import { HttpError, ERROR_CODES } from "../lib/http.js";
import { zodIssuesToDetails } from "./errorHandler.js";

export interface ValidateSchemas {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
}

const MESSAGES = {
  body: "Invalid request body",
  query: "Invalid query parameters",
  params: "Invalid path parameters",
} as const;

/**
 * Parses req.body / req.query / req.params with the given zod schemas and stores the parsed (transformed)
 * values in res.locals.body / res.locals.query / res.locals.params. req itself is never mutated
 * (Express 5's req.query is a getter). On failure it forwards a 400 VALIDATION_ERROR HttpError with
 * `details` to the error handler. A missing body is parsed as {} so field-level "required" issues are reported.
 */
export function validate(schemas: ValidateSchemas): RequestHandler {
  return (req, res, next) => {
    for (const source of ["params", "query", "body"] as const) {
      const schema = schemas[source];
      if (!schema) continue;
      const input = source === "body" ? (req.body ?? {}) : req[source];
      const result = schema.safeParse(input);
      if (!result.success) {
        return next(
          new HttpError(400, MESSAGES[source], {
            code: ERROR_CODES.VALIDATION_ERROR,
            details: zodIssuesToDetails(result.error),
            cause: result.error,
          }),
        );
      }
      res.locals[source] = result.data;
    }
    next();
  };
}

/** Typed accessors for values stored by validate(). Use with the schema's inferred type, e.g. getBody<CreateProjectInput>(res). */
export const getBody = <T>(res: Response): T => res.locals.body as T;
export const getQuery = <T>(res: Response): T => res.locals.query as T;
export const getParams = <T>(res: Response): T => res.locals.params as T;

/** Schema-typed variants: getValidated(res, "body", createProjectSchema) -> z.output<typeof schema>. */
export function getValidated<S extends z.ZodType>(res: Response, source: keyof ValidateSchemas, _schema: S): z.output<S> {
  return res.locals[source] as z.output<S>;
}
