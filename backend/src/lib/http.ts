import type { NextFunction, Request, RequestHandler, Response } from "express";

/** Machine-readable error codes (API.md "Errors"). */
export const ERROR_CODES = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  UNSUPPORTED_MEDIA_TYPE: "UNSUPPORTED_MEDIA_TYPE",
  RATE_LIMITED: "RATE_LIMITED",
  INTERNAL: "INTERNAL",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** One entry of a VALIDATION_ERROR `details` array. */
export interface ErrorDetail {
  path: string;
  message: string;
}

/** The JSON body of every error response. `extra` fields are spread alongside. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  details?: ErrorDetail[];
  [extra: string]: unknown;
}

/** Default code for an HTTP status (used when an HttpError is built without an explicit code). */
export function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400: return ERROR_CODES.VALIDATION_ERROR;
    case 401: return ERROR_CODES.UNAUTHORIZED;
    case 403: return ERROR_CODES.FORBIDDEN;
    case 404: return ERROR_CODES.NOT_FOUND;
    case 409: return ERROR_CODES.CONFLICT;
    case 413: return ERROR_CODES.PAYLOAD_TOO_LARGE;
    case 415: return ERROR_CODES.UNSUPPORTED_MEDIA_TYPE;
    case 429: return ERROR_CODES.RATE_LIMITED;
    case 503: return ERROR_CODES.SERVICE_UNAVAILABLE;
    default: return status >= 500 ? ERROR_CODES.INTERNAL : ERROR_CODES.VALIDATION_ERROR;
  }
}

export interface HttpErrorOptions {
  code?: ErrorCode;
  details?: ErrorDetail[];
  /** Extra top-level response fields, e.g. { activeDeploymentId }. Must not contain error/code/details. */
  extra?: Record<string, unknown>;
  cause?: unknown;
}

/** An error whose message is safe to send to the client. Thrown anywhere; rendered by errorHandler. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: ErrorDetail[];
  readonly extra?: Record<string, unknown>;

  constructor(status: number, message: string, options: HttpErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HttpError";
    this.status = status;
    this.code = options.code ?? codeForStatus(status);
    if (options.details) this.details = options.details;
    if (options.extra) this.extra = options.extra;
  }

  toBody(): ErrorBody {
    const body: ErrorBody = { ...(this.extra ?? {}), error: this.message, code: this.code };
    if (this.details) body.details = this.details;
    return body;
  }
}

export const isHttpError = (value: unknown): value is HttpError => value instanceof HttpError;

export const badRequest = (message: string, details?: ErrorDetail[]) =>
  new HttpError(400, message, { code: ERROR_CODES.VALIDATION_ERROR, ...(details ? { details } : {}) });
export const unauthorized = (message = "Unauthorized") => new HttpError(401, message);
export const forbidden = (message = "Forbidden") => new HttpError(403, message);
export const notFound = (message = "Not found") => new HttpError(404, message);
export const conflict = (message: string, extra?: Record<string, unknown>) =>
  new HttpError(409, message, extra ? { extra } : {});
export const tooManyRequests = (message = "Too many requests") => new HttpError(429, message);
export const serviceUnavailable = (message = "Service unavailable", extra?: Record<string, unknown>) =>
  new HttpError(503, message, extra ? { extra } : {});

/** Prisma known-request-error shape (duck-typed so this module does not import the client). */
export interface PrismaKnownError {
  code: string;
  meta?: Record<string, unknown>;
  message: string;
}

export function isPrismaError(error: unknown, code?: string): error is PrismaKnownError {
  if (typeof error !== "object" || error === null) return false;
  const c = (error as { code?: unknown }).code;
  if (typeof c !== "string" || !/^P\d{4}$/.test(c)) return false;
  return code === undefined || c === code;
}

/**
 * True for a unique-constraint violation (P2002), optionally only when it involves `field`
 * (matched against meta + message, like the old isDomainConflict check).
 */
export function isUniqueViolation(error: unknown, field?: string): boolean {
  if (!isPrismaError(error, "P2002")) return false;
  if (!field) return true;
  const haystack = JSON.stringify(error.meta ?? {}) + String(error.message ?? "");
  return haystack.toLowerCase().includes(field.toLowerCase());
}

/**
 * Express 5 already forwards rejected promises (and sync throws) from handlers to the error middleware,
 * so this is not required. It is a typed wrapper kept for explicitness / Express 4-style code: it also
 * forwards errors itself, so behaviour is identical either way.
 */
export function asyncHandler<Req extends Request = Request, Res extends Response = Response>(
  fn: (req: Req, res: Res, next: NextFunction) => unknown,
): RequestHandler {
  return (req, res, next) => {
    try {
      Promise.resolve(fn(req as Req, res as Res, next)).catch(next);
    } catch (error) {
      next(error);
    }
  };
}

/** Sends a success response: `{ success: true, ...body }` with the given status. */
export function send<T extends Record<string, unknown>>(res: Response, status: number, body: T): Response {
  return res.status(status).json({ success: true, ...body });
}
