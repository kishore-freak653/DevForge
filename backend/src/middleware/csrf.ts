/**
 * CSRF protection for a cookie-authenticated JSON API.
 *
 * Auth is an httpOnly `access_token` cookie (sameSite=lax). SameSite=lax already
 * blocks most cross-site POSTs, but not same-site (sibling subdomain) attacks or
 * older browsers, so we additionally verify the request's origin.
 *
 * Rules for unsafe methods (POST, PUT, PATCH, DELETE):
 *  1. Paths under an exempt prefix (default "/webhooks/") are skipped: GitHub calls
 *     them server-to-server and they are authenticated by HMAC signature, not cookies.
 *  2. The Origin header (or, if absent, the origin of the Referer) must exactly equal
 *     one of allowedOrigins (scheme + host + port; no substring/prefix matching).
 *  3. If neither Origin nor Referer is present:
 *       - no Cookie header  -> allowed. A request without cookies carries no ambient
 *         credentials, so it cannot be a CSRF attack (CSRF works by making the
 *         victim's browser attach the victim's cookie). This keeps curl / scripts /
 *         server-to-server clients working; they must authenticate some other way.
 *       - Cookie present    -> rejected. Browsers always send Origin on cross-origin
 *         and on same-origin non-GET fetch/XHR, so a cookie without any origin info
 *         is suspicious (e.g. stripped by a privacy proxy) and we fail closed.
 *  4. On /api and /auth, requests that carry a body must be Content-Type
 *     application/json (415 otherwise). HTML forms can only send urlencoded,
 *     multipart or text/plain without a CORS preflight, so this blocks
 *     "simple request" form CSRF even if the origin check were bypassed.
 *     Body-less requests (no content-length / content-length 0, no transfer-encoding)
 *     are allowed with any content type.
 */

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ERROR_CODES } from "../lib/http.js";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const JSON_ONLY_PREFIXES = ["/api", "/auth"];

/** The subset of an Express request the middleware reads (tests pass plain objects). */
type CsrfRequest = Pick<Request, "method" | "headers"> &
  Partial<Pick<Request, "get" | "path" | "originalUrl" | "url">>;

export interface AllowedOriginsOptions {
  clientOrigin?: string;
  production?: boolean;
}

export interface CsrfOptions {
  allowedOrigins?: string[];
  exemptPaths?: string[];
}

function toOrigin(value: unknown): string | null {
  if (!value || typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Build the allowed-origin list from CLIENT_ORIGIN (comma-separated).
 * Invalid entries are dropped and duplicates are removed. The local origin is
 * included outside production for local development.
 */
export function getAllowedOrigins({
  clientOrigin = process.env.CLIENT_ORIGIN,
  production = process.env.NODE_ENV === "production",
}: AllowedOriginsOptions = {}): string[] {
  const list = String(clientOrigin || "")
    .split(",")
    .map((entry) => toOrigin(entry))
    .filter((o): o is string => Boolean(o));
  if (!production) list.push("http://localhost:3000");
  return [...new Set(list)];
}

function header(req: CsrfRequest, name: string): string | undefined {
  if (typeof req.get === "function") return req.get(name);
  const value = req.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function hasBody(req: CsrfRequest): boolean {
  if (header(req, "transfer-encoding")) return true;
  const length = header(req, "content-length");
  if (length === undefined || length === null || length === "") return false;
  const n = Number(length);
  return !Number.isFinite(n) || n > 0;
}

function isJson(req: CsrfRequest): boolean {
  const type = header(req, "content-type");
  if (!type) return false;
  return type.split(";")[0].trim().toLowerCase() === "application/json";
}

function matchesPrefix(path: string, prefix: string): boolean {
  // "/api" matches "/api" and "/api/..." but not "/apix"
  return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

const forbiddenBody = { error: "CSRF check failed", code: ERROR_CODES.FORBIDDEN };
const unsupportedBody = { error: "Content-Type must be application/json", code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE };

export function csrfProtection({ allowedOrigins = getAllowedOrigins(), exemptPaths = ["/webhooks/"] }: CsrfOptions = {}): RequestHandler {
  const allowed = new Set(allowedOrigins.map((o) => toOrigin(o)).filter((o): o is string => Boolean(o)));

  return function csrfMiddleware(req: CsrfRequest, res: Response, next: NextFunction) {
    const method = String(req.method || "GET").toUpperCase();
    if (!UNSAFE_METHODS.has(method)) return next();

    const path = req.path ?? (req.originalUrl || req.url || "/").split("?")[0];
    if (exemptPaths.some((prefix) => path.startsWith(prefix))) return next();

    const originHeader = header(req, "origin");
    const refererHeader = header(req, "referer");
    const cookieHeader = header(req, "cookie");

    if (originHeader || refererHeader) {
      // An Origin header that is present wins over Referer (including Origin: null).
      const origin = originHeader ? toOrigin(originHeader) : toOrigin(refererHeader);
      if (!origin || !allowed.has(origin)) {
        return res.status(403).json(forbiddenBody);
      }
    } else if (cookieHeader) {
      return res.status(403).json(forbiddenBody);
    }

    if (JSON_ONLY_PREFIXES.some((prefix) => matchesPrefix(path, prefix)) && hasBody(req) && !isJson(req)) {
      return res.status(415).json(unsupportedBody);
    }

    return next();
  };
}
