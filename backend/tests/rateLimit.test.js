import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore, rateLimit } from "../src/lib/rateLimit.js";

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function hit(middleware, ip = "1.2.3.4") {
  const res = mockRes();
  let nextCalled = false;
  await middleware({ ip, baseUrl: "/api/auth", route: { path: "/login" } }, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

const failingStore = () => {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async hit() {
      calls += 1;
      throw new Error("connection refused");
    },
  };
};

test("uses the injected store and returns 429 with Retry-After over the limit", async () => {
  const limiter = rateLimit({ windowMs: 60_000, max: 2, message: "slow down", store: createMemoryStore() });
  assert.equal((await hit(limiter)).nextCalled, true);
  assert.equal((await hit(limiter)).nextCalled, true);
  const { res, nextCalled } = await hit(limiter);
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 429);
  assert.deepEqual(res.body, { error: "slow down", code: "RATE_LIMITED" });
  assert.ok(Number(res.headers["Retry-After"]) >= 1);
});

test("falls back to the in-memory limiter when the DB store fails (still limits)", async () => {
  const store = failingStore();
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const limiter = rateLimit({ windowMs: 60_000, max: 1, store });
    assert.equal((await hit(limiter)).nextCalled, true);
    const blocked = await hit(limiter);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.res.statusCode, 429);
    // Different IP has its own bucket.
    assert.equal((await hit(limiter, "5.6.7.8")).nextCalled, true);
  } finally {
    console.error = originalError;
  }
  assert.equal(store.calls, 3);
  assert.equal(logged.length, 1, "DB failure is logged once");
});

test("keys include the prefix so different routes do not share a bucket", async () => {
  const keys = [];
  const store = {
    async hit(key) {
      keys.push(key);
      return { count: 1, resetAt: new Date(Date.now() + 1000) };
    },
  };
  const limiter = rateLimit({ store });
  await hit(limiter);
  const custom = rateLimit({ store, prefix: "custom" });
  await hit(custom);
  assert.deepEqual(keys, ["/api/auth/login:1.2.3.4", "custom:1.2.3.4"]);
});
