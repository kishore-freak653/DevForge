import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  REFRESH_GRACE_MS,
  buildCookieOptions,
  classifyRefresh,
  clearCookieOptions,
  createSessionStatusChecker,
  createTtlCache,
  generateRefreshToken,
  hashRefreshToken,
  isSessionActive,
  parseDurationMs,
  parseTtlDays,
  truncateUserAgent,
} from "../src/lib/sessions.js";

test("refresh tokens are 32 random bytes, base64url", () => {
  const a = generateRefreshToken();
  const b = generateRefreshToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(a, "base64url").length, 32);
});

test("hashRefreshToken is sha256 hex and deterministic", () => {
  const token = "abc";
  assert.equal(hashRefreshToken(token), createHash("sha256").update(token).digest("hex"));
  assert.equal(hashRefreshToken(token), hashRefreshToken(token));
  assert.notEqual(hashRefreshToken(token), hashRefreshToken("abd"));
  assert.equal(hashRefreshToken(token).length, 64);
});

test("parseDurationMs", () => {
  assert.equal(parseDurationMs(undefined, 900_000), 900_000);
  assert.equal(parseDurationMs("", 900_000), 900_000);
  assert.equal(parseDurationMs("15m", 1), 900_000);
  assert.equal(parseDurationMs("30s", 1), 30_000);
  assert.equal(parseDurationMs("1h", 1), 3_600_000);
  assert.equal(parseDurationMs("2d", 1), 172_800_000);
  assert.equal(parseDurationMs("500ms", 1), 500);
  assert.equal(parseDurationMs("900", 1), 900_000);
  assert.equal(parseDurationMs(" 10M ", 1), 600_000);
  assert.throws(() => parseDurationMs("fifteen", 1), /Invalid duration/);
  assert.throws(() => parseDurationMs("0m", 1), /Invalid duration/);
  assert.throws(() => parseDurationMs("-5m", 1), /Invalid duration/);
});

test("parseTtlDays", () => {
  assert.equal(parseTtlDays(undefined, 30), 30);
  assert.equal(parseTtlDays("", 30), 30);
  assert.equal(parseTtlDays("7", 30), 7);
  assert.equal(parseTtlDays("0.5", 30), 0.5);
  assert.throws(() => parseTtlDays("0", 30));
  assert.throws(() => parseTtlDays("abc", 30));
});

test("cookie options", () => {
  const dev = buildCookieOptions({ production: false, accessTtlMs: 900_000, refreshTtlMs: 30 * 86_400_000 });
  assert.deepEqual(dev.access, { httpOnly: true, secure: false, sameSite: "lax", maxAge: 900_000, path: "/" });
  assert.deepEqual(dev.refresh, {
    httpOnly: true,
    secure: false,
    sameSite: "lax",
    maxAge: 30 * 86_400_000,
    path: "/auth",
  });
  const prod = buildCookieOptions({ production: true, accessTtlMs: 1, refreshTtlMs: 2 });
  assert.equal(prod.access.secure, true);
  assert.equal(prod.refresh.secure, true);
  assert.deepEqual(clearCookieOptions(prod.refresh), { httpOnly: true, secure: true, sameSite: "lax", path: "/auth" });
});

test("truncateUserAgent", () => {
  assert.equal(truncateUserAgent("x".repeat(300)).length, 255);
  assert.equal(truncateUserAgent("curl/8"), "curl/8");
  assert.equal(truncateUserAgent(undefined), null);
  assert.equal(truncateUserAgent(""), null);
});

test("classifyRefresh", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const future = new Date(now.getTime() + 60_000);
  const past = new Date(now.getTime() - 1);
  const ago = (ms) => new Date(now.getTime() - ms);

  assert.equal(classifyRefresh(null, now), "missing");
  assert.equal(classifyRefresh({ expiresAt: future, revokedAt: null, replacedById: null }, now), "ok");
  assert.equal(classifyRefresh({ expiresAt: past, revokedAt: null, replacedById: null }, now), "expired");
  assert.equal(classifyRefresh({ expiresAt: future, revokedAt: ago(5), replacedById: null }, now), "revoked");
  // Rotated moments ago: benign race between tabs.
  assert.equal(classifyRefresh({ expiresAt: future, revokedAt: ago(2_000), replacedById: "s2" }, now), "in_progress");
  assert.equal(
    classifyRefresh({ expiresAt: future, revokedAt: ago(REFRESH_GRACE_MS - 1), replacedById: "s2" }, now),
    "in_progress",
  );
  // Rotated long ago: reuse.
  assert.equal(classifyRefresh({ expiresAt: future, revokedAt: ago(REFRESH_GRACE_MS), replacedById: "s2" }, now), "reuse");
  assert.equal(classifyRefresh({ expiresAt: past, revokedAt: ago(60_000), replacedById: "s2" }, now), "reuse");
  // Custom grace.
  assert.equal(classifyRefresh({ expiresAt: future, revokedAt: ago(2_000), replacedById: "s2" }, now, 1_000), "reuse");
});

test("isSessionActive", () => {
  const now = Date.now();
  assert.equal(isSessionActive(null, now), false);
  assert.equal(isSessionActive({ revokedAt: null, expiresAt: new Date(now + 1000) }, now), true);
  assert.equal(isSessionActive({ revokedAt: new Date(now), expiresAt: new Date(now + 1000) }, now), false);
  assert.equal(isSessionActive({ revokedAt: null, expiresAt: new Date(now - 1) }, now), false);
});

test("ttl cache expires entries and caps size", () => {
  let t = 0;
  const cache = createTtlCache({ ttlMs: 100, maxEntries: 2, now: () => t });
  cache.set("a", 1);
  assert.equal(cache.get("a"), 1);
  t = 100;
  assert.equal(cache.get("a"), undefined);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.set("c", 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("c"), 3);
});

test("session status checker caches lookups for the TTL and supports invalidation", async () => {
  let t = 0;
  let loads = 0;
  const rows = {
    s1: { userId: "u1", revokedAt: null, expiresAt: new Date(10_000_000) },
    s2: { userId: "u1", revokedAt: null, expiresAt: new Date(10_000_000) },
  };
  const checker = createSessionStatusChecker({
    ttlMs: 30_000,
    now: () => t,
    loader: async (sid) => {
      loads += 1;
      return rows[sid] ?? null;
    },
  });

  assert.deepEqual(await checker.check("s1"), { userId: "u1", active: true });
  assert.deepEqual(await checker.check("s1"), { userId: "u1", active: true });
  assert.equal(loads, 1);

  // Revoked in the DB: still cached until TTL...
  rows.s1 = { ...rows.s1, revokedAt: new Date(0) };
  assert.equal((await checker.check("s1")).active, true);
  // ...but local invalidation (logout) takes effect immediately.
  checker.invalidate("s1");
  assert.equal((await checker.check("s1")).active, false);
  assert.equal(loads, 2);

  // TTL expiry triggers a reload.
  await checker.check("s2");
  rows.s2 = { ...rows.s2, revokedAt: new Date(0) };
  t = 30_000;
  assert.equal((await checker.check("s2")).active, false);

  // Unknown sessions are cached as null.
  assert.equal(await checker.check("nope"), null);

  // invalidateUser drops all of a user's entries.
  checker.invalidateUser("u1");
  const before = loads;
  await checker.check("s1");
  await checker.check("s2");
  assert.equal(loads, before + 2);
});
