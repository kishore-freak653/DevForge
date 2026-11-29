import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient, Session } from "@prisma/client";
import type { CookieOptions } from "express";
import type { DbClient } from "./prisma.js";

export type { DbClient };

type DateLike = Date | string | number;

export type RefreshClassification = "missing" | "expired" | "revoked" | "reuse" | "in_progress" | "ok";

/** Fields classifyRefresh reads from a Session row. */
export interface RefreshSessionLike {
  replacedById?: string | null;
  revokedAt?: DateLike | null;
  expiresAt: DateLike;
}

/** Session row (or cached status) fields that decide whether it is active. */
export interface SessionActivityLike {
  revokedAt?: DateLike | null;
  expiresAt: DateLike;
}

export interface SessionStatusRow {
  userId: string;
  revokedAt?: Date | null;
  expiresAt: Date;
}

interface CachedSessionStatus {
  userId: string;
  revokedAt: Date | null;
  expiresAt: Date;
}

export interface SessionCheckResult {
  userId: string;
  active: boolean;
}

export interface SessionStatusChecker {
  check(sid: string): Promise<SessionCheckResult | null>;
  invalidate(sid: string): void;
  invalidateUser(userId: string): void;
  readonly size: number;
}

export interface TtlCache<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  delete(key: K): void;
  deleteWhere(predicate: (value: V, key: K) => boolean): void;
  readonly size: number;
}

export interface AuthCookieOptions {
  access: CookieOptions;
  refresh: CookieOptions;
}

export interface CreateSessionParams {
  userId: string;
  userAgent?: string | null;
  ip?: string | null;
  ttlMs: number;
  createdAt?: Date;
  now?: Date;
}

export interface CreatedSession {
  session: Session;
  refreshToken: string;
}

export interface RotateRefreshParams {
  refreshToken: string;
  userAgent?: string | null;
  ip?: string | null;
  ttlMs: number;
  now?: Date;
}

export interface RotateRefreshResult {
  status: RefreshClassification;
  userId?: string;
  previousId?: string;
  session?: Session;
  refreshToken?: string;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a database)
// ---------------------------------------------------------------------------

/** If a refresh token is presented again within this window after it was rotated, treat it as a benign race. */
export const REFRESH_GRACE_MS = 10_000;
/** Max age of an in-memory session-status cache entry. */
export const SESSION_STATUS_TTL_MS = 30_000;
export const USER_AGENT_MAX = 255;

/** Opaque refresh token: 32 random bytes, base64url. */
export function generateRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Only this hash is stored (Session.refreshTokenHash). */
export function hashRefreshToken(token: unknown): string {
  return createHash("sha256").update(String(token)).digest("hex");
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * "15m" | "30s" | "1h" | "2d" | "500ms" | "900" (seconds) -> milliseconds.
 * Empty/undefined -> defaultMs. Invalid or non-positive -> throws (fail fast on bad config).
 */
export function parseDurationMs(value: unknown, defaultMs: number): number {
  if (value === undefined || value === null || String(value).trim() === "") return defaultMs;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(String(value));
  if (!match) throw new Error(`Invalid duration "${value}" (use e.g. 900, 30s, 15m, 1h, 1d)`);
  const ms = Math.round(Number(match[1]) * UNIT_MS[(match[2] ?? "s").toLowerCase()]);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Invalid duration "${value}"`);
  return ms;
}

/** REFRESH_TOKEN_TTL_DAYS: positive number of days (fractions allowed); empty -> default; invalid -> throws. */
export function parseTtlDays(value: unknown, defaultDays: number): number {
  if (value === undefined || value === null || String(value).trim() === "") return defaultDays;
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) throw new Error(`Invalid REFRESH_TOKEN_TTL_DAYS "${value}"`);
  return days;
}

/** Cookie options for both auth cookies. */
export function buildCookieOptions({
  production,
  accessTtlMs,
  refreshTtlMs,
}: {
  production: unknown;
  accessTtlMs: number;
  refreshTtlMs: number;
}): AuthCookieOptions {
  const base: CookieOptions = { httpOnly: true, secure: Boolean(production), sameSite: "lax" };
  return {
    access: { ...base, maxAge: accessTtlMs, path: "/" },
    refresh: { ...base, maxAge: refreshTtlMs, path: "/auth" },
  };
}

/** Options for res.clearCookie (same attributes, no maxAge/expires). */
export function clearCookieOptions(options: CookieOptions): Omit<CookieOptions, "maxAge" | "expires"> {
  const { maxAge: _maxAge, expires: _expires, ...rest } = options;
  return rest;
}

export function truncateUserAgent(userAgent: unknown, max: number = USER_AGENT_MAX): string | null {
  if (typeof userAgent !== "string" || !userAgent) return null;
  return userAgent.length > max ? userAgent.slice(0, max) : userAgent;
}

/**
 * Decides what to do with a presented refresh token's session row.
 * @returns {"missing"|"expired"|"revoked"|"reuse"|"in_progress"|"ok"}
 *  - in_progress: already rotated less than graceMs ago (e.g. two tabs refreshing at once) -> 409, client retries
 *  - reuse: already rotated longer ago -> token theft suspected, revoke the whole family
 */
export function classifyRefresh(
  session: RefreshSessionLike | null | undefined,
  now: Date | number = new Date(),
  graceMs: number = REFRESH_GRACE_MS,
): RefreshClassification {
  if (!session) return "missing";
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (session.replacedById) {
    const rotatedAt = session.revokedAt ? new Date(session.revokedAt).getTime() : 0;
    return nowMs - rotatedAt < graceMs ? "in_progress" : "reuse";
  }
  if (session.revokedAt) return "revoked";
  if (new Date(session.expiresAt).getTime() <= nowMs) return "expired";
  return "ok";
}

/** Whether a session row (or cached status) currently authorizes requests. */
export function isSessionActive(status: SessionActivityLike | null | undefined, now: number = Date.now()): boolean {
  return Boolean(status && !status.revokedAt && new Date(status.expiresAt).getTime() > now);
}

/** Tiny Map-backed TTL cache. */
export function createTtlCache<K, V>({
  ttlMs,
  maxEntries = 10_000,
  now = () => Date.now(),
}: {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
}): TtlCache<K, V> {
  const map = new Map<K, { value: V; expiresAt: number }>();
  return {
    get(key: K) {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        map.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key: K, value: V) {
      if (map.size >= maxEntries) {
        const t = now();
        for (const [k, e] of map) if (e.expiresAt <= t) map.delete(k);
        // Still full: drop the oldest insertion.
        if (map.size >= maxEntries) {
          const oldest = map.keys().next();
          if (!oldest.done) map.delete(oldest.value);
        }
      }
      map.set(key, { value, expiresAt: now() + ttlMs });
    },
    delete(key: K) {
      map.delete(key);
    },
    deleteWhere(predicate: (value: V, key: K) => boolean) {
      for (const [k, e] of map) if (predicate(e.value, k)) map.delete(k);
    },
    get size() {
      return map.size;
    },
  };
}

/**
 * Session-status lookup with a short in-memory cache, so authMiddleware doesn't hit the DB per request.
 * loader(sid) -> {userId, revokedAt, expiresAt} | null.
 * check(sid) -> {userId, active} | null.
 */
export function createSessionStatusChecker({
  loader,
  ttlMs = SESSION_STATUS_TTL_MS,
  now = () => Date.now(),
}: {
  loader: (sid: string) => Promise<SessionStatusRow | null | undefined> | SessionStatusRow | null | undefined;
  ttlMs?: number;
  now?: () => number;
}): SessionStatusChecker {
  const cache = createTtlCache<string, CachedSessionStatus | null>({ ttlMs, now });
  return {
    async check(sid: string) {
      let status = cache.get(sid);
      if (status === undefined) {
        const row = await loader(sid);
        status = row ? { userId: row.userId, revokedAt: row.revokedAt ?? null, expiresAt: row.expiresAt } : null;
        cache.set(sid, status);
      }
      if (!status) return null;
      return { userId: status.userId, active: isSessionActive(status, now()) };
    },
    invalidate(sid: string) {
      cache.delete(sid);
    },
    invalidateUser(userId: string) {
      cache.deleteWhere((status) => status?.userId === userId);
    },
    get size() {
      return cache.size;
    },
  };
}

// ---------------------------------------------------------------------------
// Database operations (prisma is imported lazily so pure helpers stay DB-free for tests)
// ---------------------------------------------------------------------------

async function getDb(db?: PrismaClient): Promise<PrismaClient>;
async function getDb(db?: DbClient): Promise<DbClient>;
async function getDb(db?: DbClient): Promise<DbClient> {
  if (db) return db;
  return (await import("./prisma.js")).prisma;
}

async function loadSessionStatus(sid: string): Promise<SessionStatusRow | null> {
  const db = await getDb();
  return db.session.findUnique({
    where: { id: sid },
    select: { userId: true, revokedAt: true, expiresAt: true },
  });
}

/** Process-wide checker shared by authMiddleware and the auth controller (which invalidates on revoke). */
export const sessionStatus = createSessionStatusChecker({ loader: loadSessionStatus });

/** Creates a session row; returns the row and the raw refresh token (never stored). */
export async function createSession(
  { userId, userAgent, ip, ttlMs, createdAt, now = new Date() }: CreateSessionParams,
  db?: DbClient,
): Promise<CreatedSession> {
  const client = await getDb(db);
  const refreshToken = generateRefreshToken();
  const session = await client.session.create({
    data: {
      userId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      userAgent: truncateUserAgent(userAgent),
      ip: ip ? String(ip).slice(0, 64) : null,
      createdAt: createdAt ?? now,
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + ttlMs),
    },
  });
  return { session, refreshToken };
}

class RotationRaceLost extends Error {}

/**
 * Validates and rotates a refresh token atomically.
 *  status "ok" carries the new session + refresh token; "reuse" means the user's sessions were all revoked.
 */
export async function rotateRefreshToken(
  { refreshToken, userAgent, ip, ttlMs, now = new Date() }: RotateRefreshParams,
  db?: PrismaClient,
): Promise<RotateRefreshResult> {
  const client = await getDb(db);
  const tokenHash = hashRefreshToken(refreshToken);
  try {
    return await client.$transaction(async (tx): Promise<RotateRefreshResult> => {
      const old = await tx.session.findUnique({ where: { refreshTokenHash: tokenHash } });
      const status = classifyRefresh(old, now);

      // classifyRefresh returns "missing" for a null row, so `old` is set on every path below.
      if (status === "reuse" && old) {
        await tx.session.updateMany({ where: { userId: old.userId, revokedAt: null }, data: { revokedAt: now } });
        return { status, userId: old.userId, previousId: old.id };
      }
      if (status !== "ok" || !old) return { status, userId: old?.userId, previousId: old?.id };

      const created = await createSession(
        { userId: old.userId, userAgent: userAgent ?? old.userAgent, ip: ip ?? old.ip, ttlMs, createdAt: old.createdAt, now },
        tx,
      );
      // Conditional update: if a concurrent refresh already rotated this row, count is 0 and we roll back.
      const updated = await tx.session.updateMany({
        where: { id: old.id, revokedAt: null, replacedById: null },
        data: { revokedAt: now, replacedById: created.session.id, lastUsedAt: now },
      });
      if (updated.count !== 1) throw new RotationRaceLost();

      return { status, userId: old.userId, previousId: old.id, ...created };
    });
  } catch (error) {
    if (error instanceof RotationRaceLost) return { status: "in_progress" };
    throw error;
  }
}

export async function findSessionByRefreshToken(refreshToken: string, db?: DbClient): Promise<Session | null> {
  const client = await getDb(db);
  return client.session.findUnique({ where: { refreshTokenHash: hashRefreshToken(refreshToken) } });
}

/** Revokes one of the user's sessions. Returns true if a session was revoked. */
export async function revokeSession(
  { id, userId, now = new Date() }: { id: string; userId: string; now?: Date },
  db?: DbClient,
): Promise<boolean> {
  const client = await getDb(db);
  const { count } = await client.session.updateMany({
    where: { id, userId, revokedAt: null },
    data: { revokedAt: now },
  });
  sessionStatus.invalidate(id);
  return count > 0;
}

/** Revokes every active session of a user. Returns the number revoked. */
export async function revokeAllSessions(
  userId: string,
  { now = new Date() }: { now?: Date } = {},
  db?: DbClient,
): Promise<number> {
  const client = await getDb(db);
  const { count } = await client.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  sessionStatus.invalidateUser(userId);
  return count;
}

export async function listActiveSessions(userId: string, { now = new Date() }: { now?: Date } = {}, db?: DbClient) {
  const client = await getDb(db);
  return client.session.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true, userAgent: true, ip: true, createdAt: true, lastUsedAt: true },
    orderBy: { lastUsedAt: "desc" },
  });
}
