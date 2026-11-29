import type { Request, RequestHandler } from "express";
import { jwtVerify } from "jose";
import { authCookieName, jwtSigningKey } from "../config/jwt.js";
import { sessionStatus } from "../lib/sessions.js";
import { ERROR_CODES, unauthorized } from "../lib/http.js";

const UNAUTHORIZED_BODY = { error: "Unauthorized", code: ERROR_CODES.UNAUTHORIZED };

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      sessionId?: string;
    }
  }
}

/** Returns whether session `sid` (belonging to `userId`) is still active. */
export type SessionChecker = (sid: string, userId: string) => Promise<boolean>;

const defaultChecker: SessionChecker = async (sid, userId) => {
  const status = await sessionStatus.check(sid);
  return Boolean(status && status.active && status.userId === userId);
};

/**
 * Builds the auth middleware. `checkSession` is injectable for tests; the default uses a 30s in-memory cache
 * of Session rows (see lib/sessions.js).
 */
export function createAuthMiddleware({ checkSession = defaultChecker }: { checkSession?: SessionChecker } = {}): RequestHandler {
  return async function authMiddleware(req, res, next) {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const token = cookies?.[authCookieName];

    if (typeof token !== "string" || !token) {
      return res.status(401).json(UNAUTHORIZED_BODY);
    }

    let sub: string;
    let sid: string;
    try {
      const { payload } = await jwtVerify(token, jwtSigningKey, { algorithms: ["HS256"] });
      // Tokens without sid predate sessions (old 7-day tokens): force a one-time re-login.
      if (!payload.sub || typeof payload.sid !== "string" || !payload.sid) {
        return res.status(401).json(UNAUTHORIZED_BODY);
      }
      sub = payload.sub;
      sid = payload.sid;
    } catch {
      return res.status(401).json(UNAUTHORIZED_BODY);
    }

    let active: boolean;
    try {
      active = await checkSession(sid, sub);
    } catch (error) {
      console.error("Session status check failed:", error);
      return res.status(503).json({ error: "Unable to verify session", code: ERROR_CODES.SERVICE_UNAVAILABLE });
    }
    if (!active) {
      return res.status(401).json(UNAUTHORIZED_BODY);
    }

    req.userId = sub;
    req.sessionId = sid;
    return next();
  };
}

export const authMiddleware: RequestHandler = createAuthMiddleware();

/** The authenticated user id set by authMiddleware (throws 401 if the middleware did not run). */
export function requireUserId(req: Request): string {
  if (!req.userId) throw unauthorized();
  return req.userId;
}
