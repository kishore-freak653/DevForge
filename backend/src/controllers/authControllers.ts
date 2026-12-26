import type { Request, RequestHandler, Response } from "express";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "../lib/prisma.js";
import { logAudit } from "../lib/audit.js";
import { badRequest, conflict, isUniqueViolation, notFound, unauthorized, HttpError } from "../lib/http.js";
import { getBody } from "../middleware/validate.js";
import { requireUserId } from "../middleware/auth.middleware.js";
import { loginSchema, type RegisterInput } from "../schemas/auth.js";
import {
  accessTokenTtlMs,
  authCookieName,
  authCookieOptions,
  jwtSigningKey,
  refreshCookieName,
  refreshCookieOptions,
  refreshTokenTtlMs,
} from "../config/jwt.js";
import {
  clearCookieOptions,
  createSession,
  findSessionByRefreshToken,
  listActiveSessions,
  revokeAllSessions,
  revokeSession,
  rotateRefreshToken,
  sessionStatus,
} from "../lib/sessions.js";

interface TokenUser {
  id: string;
  email: string;
}

interface SessionRef {
  id: string;
  userId: string;
}

const INVALID_CREDENTIALS = "Invalid email or password";
const DUPLICATE_EMAIL = "A user with this email already exists";

async function signAccessToken(user: TokenUser, sessionId: string): Promise<string> {
  return new SignJWT({ email: user.email, sid: sessionId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(Math.floor((Date.now() + accessTokenTtlMs) / 1000))
    .sign(jwtSigningKey);
}

async function setAuthCookies(res: Response, user: TokenUser, sessionId: string, refreshToken: string): Promise<void> {
  const accessToken = await signAccessToken(user, sessionId);
  res.cookie(authCookieName, accessToken, authCookieOptions);
  res.cookie(refreshCookieName, refreshToken, refreshCookieOptions);
}

function clearAuthCookies(res: Response): void {
  res.clearCookie(authCookieName, clearCookieOptions(authCookieOptions));
  res.clearCookie(refreshCookieName, clearCookieOptions(refreshCookieOptions));
}

function clientMeta(req: Request): { userAgent: string | null; ip: string | null } {
  return { userAgent: req.get?.("user-agent") ?? null, ip: req.ip ?? null };
}

function readCookie(req: Request, name: string): string | undefined {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" && value ? value : undefined;
}

/** 401 that also clears both auth cookies (refresh failures). */
function unauthorizedAndClear(res: Response): HttpError {
  clearAuthCookies(res);
  return unauthorized();
}

/** POST /auth/register (body validated by registerSchema). */
export const register: RequestHandler = async (req, res) => {
  const { name, email, password } = getBody<RegisterInput>(res);
  const meta = clientMeta(req);

  const existingUser = await prisma.user.findUnique({ where: { email } });
  if (existingUser) {
    console.warn("[auth] register failed", { reason: "email_already_exists", email, ip: meta.ip });
    throw conflict(DUPLICATE_EMAIL);
  }

  const passwordHash = await argonHash(password);
  let user;
  try {
    user = await prisma.user.create({
      data: { name, email, passwordHash },
      select: { id: true, name: true, email: true, createdAt: true },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      console.warn("[auth] register failed", { reason: "email_already_exists", email, ip: meta.ip });
      throw conflict(DUPLICATE_EMAIL);
    }
    console.error("[auth] register failed", { reason: "internal_error", email, ip: meta.ip, error });
    throw error;
  }

  await logAudit({ userId: user.id, action: "user.register", entityType: "User", entityId: user.id });
  console.log("[auth] register success", { userId: user.id, email: user.email, ip: meta.ip });

  res.status(201).json({ success: true, user });
};

/**
 * POST /auth/login. Missing fields -> 400; wrong type / oversized -> 401 (same as a wrong password,
 * so the response does not reveal which check failed).
 */
export const login: RequestHandler = async (req, res) => {
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const meta = clientMeta(req);
  if (!raw.email || !raw.password) {
    console.warn("[auth] login failed", { reason: "missing_credentials", ip: meta.ip });
    throw badRequest("Email and password are required");
  }

  const parsed = loginSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn("[auth] login failed", {
      reason: "invalid_credentials",
      email: typeof raw.email === "string" ? raw.email : null,
      ip: meta.ip,
    });
    throw unauthorized(INVALID_CREDENTIALS);
  }
  const { email, password } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });
  const passwordMatches = user ? await argonVerify(user.passwordHash, password) : false;
  if (!user || !passwordMatches) {
    console.warn("[auth] login failed", { reason: "invalid_credentials", email, ip: meta.ip });
    throw unauthorized(INVALID_CREDENTIALS);
  }

  const { session, refreshToken } = await createSession({
    userId: user.id,
    ...clientMeta(req),
    ttlMs: refreshTokenTtlMs,
  });
  await setAuthCookies(res, user, session.id, refreshToken);

  await logAudit({
    userId: user.id,
    action: "user.login",
    entityType: "User",
    entityId: user.id,
    details: { sessionId: session.id },
  });
  console.log("[auth] login success", {
    userId: user.id,
    sessionId: session.id,
    email: user.email,
    ip: meta.ip,
  });

  res.json({ success: true, user: { id: user.id, name: user.name, email: user.email } });
};

/** POST /auth/refresh: rotates the refresh token (409 during the concurrent-rotation grace window). */
export const refresh: RequestHandler = async (req, res) => {
  const refreshToken = readCookie(req, refreshCookieName);
  if (!refreshToken) throw unauthorizedAndClear(res);

  const result = await rotateRefreshToken({ refreshToken, ...clientMeta(req), ttlMs: refreshTokenTtlMs });

  if (result.status === "in_progress") {
    // A concurrent request already rotated this token moments ago; its response carries the new cookies.
    // Don't touch cookies here, the client just retries its original request.
    throw conflict("refresh in progress");
  }

  if (result.status === "reuse") {
    if (result.userId && result.previousId) {
      sessionStatus.invalidateUser(result.userId);
      await logAudit({
        userId: result.userId,
        action: "session.refresh_reuse_detected",
        entityType: "Session",
        entityId: result.previousId,
        details: { ip: req.ip ?? null },
      });
    }
    throw unauthorizedAndClear(res);
  }

  if (result.status !== "ok" || !result.userId || !result.session || !result.refreshToken) {
    throw unauthorizedAndClear(res);
  }

  if (result.previousId) sessionStatus.invalidate(result.previousId);
  const user = await prisma.user.findUnique({ where: { id: result.userId }, select: { id: true, email: true } });
  if (!user) throw unauthorizedAndClear(res);

  await setAuthCookies(res, user, result.session.id, result.refreshToken);
  res.json({ success: true });
};

/** Resolves the caller's session from the refresh cookie, or failing that a (possibly expired) access token. */
async function resolveCurrentSession(req: Request): Promise<SessionRef | null> {
  const refreshToken = readCookie(req, refreshCookieName);
  if (refreshToken) {
    const session = await findSessionByRefreshToken(refreshToken);
    if (session) return { id: session.id, userId: session.userId };
  }
  const accessToken = readCookie(req, authCookieName);
  if (accessToken) {
    try {
      // Accept an expired access token here: logging out should still revoke its session.
      const { payload } = await jwtVerify(accessToken, jwtSigningKey, {
        algorithms: ["HS256"],
        clockTolerance: Math.ceil(refreshTokenTtlMs / 1000),
      });
      if (payload.sub && typeof payload.sid === "string") return { id: payload.sid, userId: payload.sub };
    } catch {
      // ignore: nothing to revoke
    }
  }
  return null;
}

/** POST /auth/logout: always clears cookies and answers 200, even if the DB is unavailable. */
export const logout: RequestHandler = async (req, res) => {
  try {
    const current = await resolveCurrentSession(req);
    if (current) {
      await revokeSession(current);
      await logAudit({ userId: current.userId, action: "user.logout", entityType: "Session", entityId: current.id });
    }
  } catch (error) {
    console.error("Unable to revoke session on logout", error);
  }
  clearAuthCookies(res);
  res.json({ success: true });
};

/** POST /auth/logout-all */
export const logoutAll: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const count = await revokeAllSessions(userId);
  await logAudit({
    userId,
    action: "user.logout_all",
    entityType: "User",
    entityId: userId,
    details: { revoked: count },
  });
  clearAuthCookies(res);
  res.json({ success: true, revoked: count });
};

/** GET /auth/sessions */
export const listSessions: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const sessions = await listActiveSessions(userId);
  res.json({ success: true, sessions: sessions.map((s) => ({ ...s, current: s.id === req.sessionId })) });
};

/** DELETE /auth/sessions/:id (unknown / foreign / malformed ids -> 404). */
export const deleteSession: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const id = (req.params as Record<string, string | undefined>).id;
  if (typeof id !== "string" || !id || id.length > 64) throw notFound("Session not found");

  const revoked = await revokeSession({ id, userId });
  if (!revoked) throw notFound("Session not found");

  const current = id === req.sessionId;
  await logAudit({ userId, action: "session.revoke", entityType: "Session", entityId: id, details: { current } });
  if (current) clearAuthCookies(res);
  res.json({ success: true, current });
};

/** GET /auth/me */
export const me: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      createdAt: true,
      githubAccount: { select: { githubUsername: true } },
    },
  });
  if (!user) throw unauthorized();

  const { githubAccount, ...rest } = user;
  res.json({ success: true, user: { ...rest, githubUsername: githubAccount?.githubUsername ?? null } });
};
