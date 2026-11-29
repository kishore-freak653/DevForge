import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { ERROR_CODES, codeForStatus, isHttpError, isPrismaError, type ErrorBody, type ErrorDetail } from "../lib/http.js";

/** Converts zod issues to API.md `details`: [{ path: "a.b", message }]. */
export function zodIssuesToDetails(error: ZodError): ErrorDetail[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join("."),
    message: issue.message,
  }));
}

function isZodError(err: unknown): err is ZodError {
  return err instanceof ZodError ||
    (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "ZodError" &&
      Array.isArray((err as { issues?: unknown }).issues));
}

interface ErrorResponse {
  status: number;
  body: ErrorBody;
}

const internal = (): ErrorResponse => ({ status: 500, body: { error: "Internal server error", code: ERROR_CODES.INTERNAL } });

/** Pure mapping from any thrown value to { status, body }. Exported for tests. */
export function toErrorResponse(err: unknown): ErrorResponse {
  if (isHttpError(err)) return { status: err.status, body: err.toBody() };

  if (isZodError(err)) {
    return {
      status: 400,
      body: { error: "Invalid request body", code: ERROR_CODES.VALIDATION_ERROR, details: zodIssuesToDetails(err) },
    };
  }

  if (isPrismaError(err)) {
    if (err.code === "P2002") return { status: 409, body: { error: "Resource already exists", code: ERROR_CODES.CONFLICT } };
    if (err.code === "P2025") return { status: 404, body: { error: "Resource not found", code: ERROR_CODES.NOT_FOUND } };
    return internal();
  }

  if (typeof err === "object" && err !== null) {
    const e = err as { type?: unknown; status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown };
    // body-parser / http-errors
    if (e.type === "entity.parse.failed") {
      return { status: 400, body: { error: "Malformed JSON body", code: ERROR_CODES.VALIDATION_ERROR } };
    }
    if (e.type === "entity.too.large") {
      return { status: 413, body: { error: "Request body too large", code: ERROR_CODES.PAYLOAD_TOO_LARGE } };
    }
    const status = typeof e.status === "number" ? e.status : typeof e.statusCode === "number" ? e.statusCode : undefined;
    if (status === 415) {
      return { status, body: { error: "Unsupported media type", code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE } };
    }
    // http-errors marks client errors whose message is safe to show with expose: true.
    if (status !== undefined && status >= 400 && status < 500 && e.expose === true && typeof e.message === "string") {
      return { status, body: { error: e.message, code: codeForStatus(status) } };
    }
  }

  return internal();
}

/** Final Express error middleware. Register after all routes (and after notFoundHandler). */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    // e.g. an SSE stream already started: let Express close the connection.
    return next(err);
  }
  const { status, body } = toErrorResponse(err);
  if (status >= 500) {
    console.error(`Unhandled error on ${req.method} ${req.originalUrl ?? req.url}:`, err);
  }
  res.status(status).json(body);
};

/** Catch-all for unmatched routes: 404 { error: "Route not found", code: "NOT_FOUND" }. */
export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "Route not found", code: ERROR_CODES.NOT_FOUND });
};
