import type { PrismaClient } from "@prisma/client";
import type { RequestHandler } from "express";
import { errorMessage } from "./errorInfo.js";
import { ERROR_CODES } from "./http.js";
import { prisma } from "./prisma.js";

export interface RateLimitHit {
  count: number;
  resetAt: Date;
}

export interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
}

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  message?: string;
  /** Defaults to the route path (req.baseUrl + req.route.path). */
  prefix?: string;
  /** For tests. */
  store?: RateLimitStore;
  /** For tests. */
  fallbackStore?: RateLimitStore;
}

interface BucketRow {
  count: number | bigint;
  resetAt: Date | string;
}

/**
 * In-memory fixed-window store. Used as the fallback when Postgres is unavailable
 * (fail open to memory, not fully open). State is per-process and lost on restart.
 */
export function createMemoryStore(): RateLimitStore {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let lastSweep = Date.now();

  return {
    async hit(key: string, windowMs: number) {
      const now = Date.now();
      if (now - lastSweep > windowMs) {
        for (const [k, entry] of hits) if (entry.resetAt <= now) hits.delete(k);
        lastSweep = now;
      }
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count += 1;
      return { count: entry.count, resetAt: new Date(entry.resetAt) };
    },
  };
}

/**
 * Postgres-backed fixed-window store (RateLimitBucket). One atomic upsert per hit,
 * so the limit holds across processes.
 */
export function createPostgresStore(client: Pick<PrismaClient, "$queryRaw"> = prisma): RateLimitStore {
  return {
    async hit(key: string, windowMs: number) {
      const windowSeconds = windowMs / 1000;
      const rows = await client.$queryRaw<BucketRow[]>`
        INSERT INTO "RateLimitBucket" ("key", "count", "resetAt")
        VALUES (${key}::text, 1, (now() AT TIME ZONE 'UTC') + make_interval(secs => ${windowSeconds}::double precision))
        ON CONFLICT ("key") DO UPDATE SET
          "count" = CASE WHEN "RateLimitBucket"."resetAt" < (now() AT TIME ZONE 'UTC') THEN 1
                         ELSE "RateLimitBucket"."count" + 1 END,
          "resetAt" = CASE WHEN "RateLimitBucket"."resetAt" < (now() AT TIME ZONE 'UTC')
                           THEN (now() AT TIME ZONE 'UTC') + make_interval(secs => ${windowSeconds}::double precision)
                           ELSE "RateLimitBucket"."resetAt" END
        RETURNING "count", "resetAt"`;
      const row = rows?.[0];
      if (!row) throw new Error("Rate limit upsert returned no row");
      return { count: Number(row.count), resetAt: new Date(row.resetAt) };
    },
  };
}

/**
 * Fixed-window rate limiter keyed by `${prefix}:${req.ip}`.
 * Backed by Postgres; on a DB error falls back to an in-memory limiter (logged once).
 * prefix defaults to the route path (req.baseUrl + req.route.path). `store`/`fallbackStore` are for tests.
 */
export function rateLimit({
  windowMs = 15 * 60 * 1000,
  max = 10,
  message = "Too many requests, please try again later",
  prefix,
  store,
  fallbackStore,
}: RateLimitOptions = {}): RequestHandler {
  const primary = store ?? createPostgresStore();
  const fallback = fallbackStore ?? createMemoryStore();
  let warned = false;

  return async (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const scope = prefix ?? `${req.baseUrl ?? ""}${req.route?.path ?? req.path ?? ""}`;
    const key = `${scope}:${ip}`;

    let result: RateLimitHit;
    try {
      result = await primary.hit(key, windowMs);
    } catch (error) {
      if (!warned) {
        warned = true;
        console.error("Rate limit store failed; falling back to in-memory limiter:", errorMessage(error));
      }
      try {
        result = await fallback.hit(key, windowMs);
      } catch {
        return next();
      }
    }

    if (result.count > max) {
      const seconds = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
      res.set("Retry-After", String(seconds));
      return res.status(429).json({ error: message, code: ERROR_CODES.RATE_LIMITED });
    }

    return next();
  };
}
