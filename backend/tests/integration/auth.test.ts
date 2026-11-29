import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { TestClient, createUserAndLogin, db, resetRateLimits, skip, useTestServer } from "./setup.js";

describe("auth", { skip }, () => {
  const ctx = useTestServer();
  beforeEach(() => resetRateLimits());

  const client = () => new TestClient(ctx.baseUrl);

  test("register validates the body (VALIDATION_ERROR with detail paths)", async () => {
    const empty = await client().post("/auth/register", {});
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, "VALIDATION_ERROR");
    assert.equal(typeof empty.body.error, "string");
    const paths = empty.body.details.map((d: { path: string }) => d.path).sort();
    assert.deepEqual(paths, ["email", "name", "password"]);
    for (const detail of empty.body.details) assert.equal(typeof detail.message, "string");

    const shortPassword = await client().post("/auth/register", { name: "A", email: "a@example.test", password: "short" });
    assert.equal(shortPassword.status, 400);
    assert.deepEqual(shortPassword.body.details.map((d: { path: string }) => d.path), ["password"]);
    assert.match(shortPassword.body.details[0].message, /8 to 128/);
  });

  test("register creates the user (201) without leaking the hash; duplicate email -> 409", async () => {
    const c = client();
    const res = await c.post("/auth/register", { name: "Ada", email: "ada@example.test", password: "password123" });
    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.user.email, "ada@example.test");
    assert.equal(res.body.user.passwordHash, undefined);

    const prisma = await db();
    const row = await prisma.user.findUnique({ where: { email: "ada@example.test" } });
    assert.ok(row);
    assert.ok(row.passwordHash.startsWith("$argon2"), "password is stored as an argon2 hash");

    const dup = await c.post("/auth/register", { name: "Ada 2", email: "ada@example.test", password: "password123" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "CONFLICT");
  });

  test("login: wrong password / unknown email -> 401 UNAUTHORIZED, missing fields -> 400", async () => {
    const { email } = await createUserAndLogin(ctx.baseUrl);
    const wrong = await client().post("/auth/login", { email, password: "not-the-password" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, "UNAUTHORIZED");
    assert.equal(wrong.body.error, "Invalid email or password");
    assert.equal(wrong.headers.getSetCookie().length, 0);

    const unknown = await client().post("/auth/login", { email: "nobody@example.test", password: "whatever123" });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, wrong.body.error);

    const missing = await client().post("/auth/login", { email });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, "VALIDATION_ERROR");
  });

  test("login sets httpOnly cookies; /auth/me returns the user", async () => {
    const { client: c, email, user } = await createUserAndLogin(ctx.baseUrl);
    assert.ok(c.cookie("access_token"));
    assert.ok(c.cookie("refresh_token"));
    assert.equal(c.jar.get("refresh_token")?.path, "/auth");

    const me = await c.get("/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.success, true);
    assert.equal(me.body.user.id, user.id);
    assert.equal(me.body.user.email, email);
    assert.equal(me.body.user.githubUsername, null);

    const anonymous = await client().get("/auth/me");
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.code, "UNAUTHORIZED");
  });

  test("refresh rotates both tokens and revokes the old session", async () => {
    const { client: c, user } = await createUserAndLogin(ctx.baseUrl);
    const oldAccess = c.cookie("access_token");
    const oldRefresh = c.cookie("refresh_token");

    const res = await c.post("/auth/refresh");
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.notEqual(c.cookie("refresh_token"), oldRefresh);
    assert.notEqual(c.cookie("access_token"), oldAccess);

    const me = await c.get("/auth/me");
    assert.equal(me.status, 200);

    const prisma = await db();
    const sessions = await prisma.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } });
    const active = sessions.filter((s) => !s.revokedAt);
    const rotated = sessions.filter((s) => s.replacedById);
    assert.equal(active.length, 1);
    assert.equal(rotated.length, 1);
    assert.equal(rotated[0]!.replacedById, active[0]!.id);
  });

  test("refresh without a cookie -> 401", async () => {
    const res = await client().post("/auth/refresh");
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "UNAUTHORIZED");
  });

  test("reusing a rotated refresh token revokes every session of the user", async () => {
    const { client: c, user, email, password } = await createUserAndLogin(ctx.baseUrl);
    const other = client();
    assert.equal((await other.post("/auth/login", { email, password })).status, 200);

    const stolen = client().copyCookiesFrom(c);
    assert.equal((await c.post("/auth/refresh")).status, 200);

    // Within the 10s grace window a replay is treated as a concurrent refresh (409, nothing revoked).
    const early = await stolen.post("/auth/refresh");
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "CONFLICT");

    // Move the rotation out of the grace window, then replay the old token.
    const prisma = await db();
    await prisma.session.updateMany({
      where: { userId: user.id, replacedById: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });
    const replay = await stolen.post("/auth/refresh");
    assert.equal(replay.status, 401);
    assert.equal(replay.body.code, "UNAUTHORIZED");

    const active = await prisma.session.count({ where: { userId: user.id, revokedAt: null } });
    assert.equal(active, 0, "all sessions revoked");
    assert.equal((await c.get("/auth/me")).status, 401, "rotated session's access token no longer works");
    assert.equal((await other.get("/auth/me")).status, 401, "unrelated session revoked too");

    const audit = await prisma.auditLog.findFirst({ where: { userId: user.id, action: "session.refresh_reuse_detected" } });
    assert.ok(audit);
  });

  test("logout revokes the session: the old access token stops working", async () => {
    const { client: c } = await createUserAndLogin(ctx.baseUrl);
    const copy = client().copyCookiesFrom(c);
    assert.equal((await copy.get("/auth/me")).status, 200);

    const res = await c.post("/auth/logout");
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(c.cookie("access_token"), undefined, "cookies cleared");
    assert.equal(c.cookie("refresh_token"), undefined);

    assert.equal((await copy.get("/auth/me")).status, 401);
    assert.equal((await copy.post("/auth/refresh")).status, 401);
  });

  test("sessions: list marks the current one, revoking another logs it out, unknown id -> 404", async () => {
    const { client: a, email, password } = await createUserAndLogin(ctx.baseUrl);
    const b = client();
    assert.equal((await b.post("/auth/login", { email, password })).status, 200);

    const list = await a.get("/auth/sessions");
    assert.equal(list.status, 200);
    assert.equal(list.body.sessions.length, 2);
    const current = list.body.sessions.filter((s: { current: boolean }) => s.current);
    assert.equal(current.length, 1);
    const otherSession = list.body.sessions.find((s: { current: boolean }) => !s.current);
    for (const s of list.body.sessions) {
      assert.deepEqual(Object.keys(s).sort(), ["createdAt", "current", "id", "ip", "lastUsedAt", "userAgent"]);
    }

    const revoke = await a.delete(`/auth/sessions/${otherSession.id}`);
    assert.equal(revoke.status, 200);
    assert.equal(revoke.body.current, false);
    assert.equal((await b.get("/auth/me")).status, 401);
    assert.equal((await a.get("/auth/me")).status, 200);

    const again = await a.delete(`/auth/sessions/${otherSession.id}`);
    assert.equal(again.status, 404);
    assert.equal(again.body.code, "NOT_FOUND");

    // Another user's session id is indistinguishable from an unknown one.
    const stranger = await createUserAndLogin(ctx.baseUrl);
    const foreign = await stranger.client.delete(`/auth/sessions/${current[0].id}`);
    assert.equal(foreign.status, 404);
    assert.equal((await a.get("/auth/me")).status, 200);
  });

  test("logout-all revokes every session", async () => {
    const { client: a, email, password, user } = await createUserAndLogin(ctx.baseUrl);
    const b = client();
    assert.equal((await b.post("/auth/login", { email, password })).status, 200);

    const res = await a.post("/auth/logout-all");
    assert.equal(res.status, 200);
    assert.equal(res.body.revoked, 2);
    assert.equal((await a.get("/auth/me")).status, 401);
    assert.equal((await b.get("/auth/me")).status, 401);

    const prisma = await db();
    assert.equal(await prisma.session.count({ where: { userId: user.id, revokedAt: null } }), 0);
  });

  test("login is rate limited: the 11th attempt -> 429 RATE_LIMITED with Retry-After", async () => {
    const c = client();
    for (let i = 0; i < 10; i += 1) {
      const res = await c.post("/auth/login", { email: "nobody@example.test", password: "wrong-password" });
      assert.equal(res.status, 401, `attempt ${i + 1}`);
    }
    const limited = await c.post("/auth/login", { email: "nobody@example.test", password: "wrong-password" });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "RATE_LIMITED");
    assert.ok(Number(limited.headers.get("retry-after")) > 0);

    // Limits are per route: register is a separate bucket.
    const register = await c.post("/auth/register", {});
    assert.equal(register.status, 400);
  });
});
