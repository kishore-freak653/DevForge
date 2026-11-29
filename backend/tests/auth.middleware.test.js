import { test, before } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";

const SECRET = "test-jwt-secret-for-unit-tests";
let createAuthMiddleware;
let authMiddleware;
let checkerCalls;

before(async () => {
  process.env.JWT_SECRET = SECRET;
  ({ createAuthMiddleware } = await import("../src/middleware/auth.middleware.ts"));
  checkerCalls = [];
  authMiddleware = createAuthMiddleware({
    checkSession: async (sid, userId) => {
      checkerCalls.push({ sid, userId });
      return sid === "active-session";
    },
  });
});

function fakeRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

function fakeNext() {
  const next = () => {
    next.calls += 1;
  };
  next.calls = 0;
  return next;
}

async function sign(claims, { secret = SECRET, sub, expiresIn = "1h" } = {}) {
  let jwt = new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(expiresIn);
  if (sub) jwt = jwt.setSubject(sub);
  return jwt.sign(new TextEncoder().encode(secret));
}

async function run(mw, req) {
  const res = fakeRes();
  const next = fakeNext();
  await mw(req, res, next);
  return { res, next, req };
}

test("no cookie -> 401", async () => {
  const { res, next, req } = await run(authMiddleware, { cookies: {} });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
  assert.equal(req.userId, undefined);
});

test("missing cookies object -> 401", async () => {
  const { res, next } = await run(authMiddleware, {});
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
});

test("garbage token -> 401", async () => {
  const { res, next } = await run(authMiddleware, { cookies: { access_token: "not.a.jwt" } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
});

test("token signed with wrong secret -> 401", async () => {
  const token = await sign({ sid: "active-session" }, { secret: "wrong-secret", sub: "user-1" });
  const { res, next } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
});

test("expired token -> 401", async () => {
  const token = await sign({ sid: "active-session" }, { sub: "user-1", expiresIn: Math.floor(Date.now() / 1000) - 60 });
  const { res, next } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
});

test("token without sub -> 401", async () => {
  const token = await sign({ foo: "bar", sid: "active-session" });
  const { res, next } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
});

test("legacy token without sid -> 401 without a session lookup", async () => {
  const before = checkerCalls.length;
  const token = await sign({ email: "a@b.c" }, { sub: "user-123", expiresIn: "7d" });
  const { res, next, req } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
  assert.equal(req.userId, undefined);
  assert.equal(checkerCalls.length, before);
});

test("revoked session -> 401", async () => {
  const token = await sign({ sid: "revoked-session" }, { sub: "user-123" });
  const { res, next, req } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(res.statusCode, 401);
  assert.equal(next.calls, 0);
  assert.equal(req.userId, undefined);
  assert.deepEqual(checkerCalls.at(-1), { sid: "revoked-session", userId: "user-123" });
});

test("session checker failure -> 503", async () => {
  const mw = createAuthMiddleware({
    checkSession: async () => {
      throw new Error("db down");
    },
  });
  const token = await sign({ sid: "active-session" }, { sub: "user-123" });
  const origError = console.error;
  console.error = () => {};
  try {
    const { res, next } = await run(mw, { cookies: { access_token: token } });
    assert.equal(res.statusCode, 503);
    assert.equal(next.calls, 0);
  } finally {
    console.error = origError;
  }
});

test("valid token with active session -> next() and req.userId/sessionId set", async () => {
  const token = await sign({ sid: "active-session" }, { sub: "user-123" });
  const { res, next, req } = await run(authMiddleware, { cookies: { access_token: token } });
  assert.equal(next.calls, 1);
  assert.equal(req.userId, "user-123");
  assert.equal(req.sessionId, "active-session");
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined);
});
