import { test } from "node:test";
import assert from "node:assert/strict";
import { csrfProtection, getAllowedOrigins } from "../src/middleware/csrf.js";
import { parseTrustProxy } from "../src/middleware/security.js";

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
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

function run(mw, { method = "POST", path = "/auth/login", headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = { method, path, headers: lower, get: (name) => lower[name.toLowerCase()] };
  const res = mockRes();
  let nextCalled = false;
  mw(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, res };
}

const json = { "content-type": "application/json", "content-length": "20" };
const mw = csrfProtection({ allowedOrigins: ["http://localhost:3000"], exemptPaths: ["/webhooks/"] });

test("allowed origin passes", () => {
  const { nextCalled } = run(mw, { headers: { origin: "http://localhost:3000", cookie: "access_token=x", ...json } });
  assert.equal(nextCalled, true);
});

test("evil origin is rejected with 403", () => {
  const { nextCalled, res } = run(mw, { headers: { origin: "http://evil.test", cookie: "access_token=x", ...json } });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, { error: "CSRF check failed", code: "FORBIDDEN" });
});

test("no substring / prefix matching on origins", () => {
  for (const origin of ["http://localhost:3000.evil.test", "http://localhost:30001", "https://localhost:3000", "null"]) {
    const { res } = run(mw, { headers: { origin, cookie: "a=b", ...json } });
    assert.equal(res.statusCode, 403, origin);
  }
});

test("missing origin and referer with cookie is rejected", () => {
  const { nextCalled, res } = run(mw, { headers: { cookie: "access_token=x", ...json } });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test("missing origin and referer without cookie passes", () => {
  const { nextCalled } = run(mw, { headers: { ...json } });
  assert.equal(nextCalled, true);
});

test("referer origin is used when Origin is absent", () => {
  assert.equal(run(mw, { headers: { referer: "http://localhost:3000/dashboard?x=1", cookie: "a=b", ...json } }).nextCalled, true);
  assert.equal(run(mw, { headers: { referer: "http://evil.test/page", cookie: "a=b", ...json } }).res.statusCode, 403);
});

test("webhook path is exempt", () => {
  const { nextCalled } = run(mw, {
    path: "/webhooks/github/123",
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "10", cookie: "a=b" },
  });
  assert.equal(nextCalled, true);
});

test("GET always passes", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    const { nextCalled } = run(mw, { method, path: "/api/project", headers: { origin: "http://evil.test", cookie: "a=b" } });
    assert.equal(nextCalled, true, method);
  }
});

test("wrong content-type with body is rejected with 415", () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
    const headers = { origin: "http://localhost:3000", cookie: "a=b", "content-length": "12" };
    if (type) headers["content-type"] = type;
    const { nextCalled, res } = run(mw, { path: "/api/project", headers });
    assert.equal(nextCalled, false, String(type));
    assert.equal(res.statusCode, 415, String(type));
    assert.ok(res.body.error);
  }
});

test("application/json with charset is accepted", () => {
  const { nextCalled } = run(mw, {
    headers: { origin: "http://localhost:3000", "content-type": "application/json; charset=utf-8", "content-length": "5" },
  });
  assert.equal(nextCalled, true);
});

test("empty body passes regardless of content-type", () => {
  assert.equal(run(mw, { method: "DELETE", path: "/api/project/1", headers: { origin: "http://localhost:3000", cookie: "a=b" } }).nextCalled, true);
  assert.equal(run(mw, { path: "/auth/logout", headers: { origin: "http://localhost:3000", "content-length": "0", "content-type": "text/plain" } }).nextCalled, true);
});

test("chunked body without JSON content-type is rejected", () => {
  const { res } = run(mw, { path: "/api/x", headers: { origin: "http://localhost:3000", "transfer-encoding": "chunked", "content-type": "text/plain" } });
  assert.equal(res.statusCode, 415);
});

test("comma-separated CLIENT_ORIGIN", () => {
  const origins = getAllowedOrigins({ clientOrigin: "https://app.example.com, https://admin.example.com:8443/ ,not a url", production: true });
  assert.deepEqual(origins, ["https://app.example.com", "https://admin.example.com:8443"]);
  const prodMw = csrfProtection({ allowedOrigins: origins });
  assert.equal(run(prodMw, { headers: { origin: "https://admin.example.com:8443", ...json } }).nextCalled, true);
  assert.equal(run(prodMw, { headers: { origin: "https://app.example.com", ...json } }).nextCalled, true);
  assert.equal(run(prodMw, { headers: { origin: "http://localhost:3000", cookie: "a=b", ...json } }).res.statusCode, 403);
});

test("localhost:3000 is added outside production only", () => {
  assert.deepEqual(getAllowedOrigins({ clientOrigin: "", production: false }), ["http://localhost:3000"]);
  assert.deepEqual(getAllowedOrigins({ clientOrigin: undefined, production: true }), []);
});

test("parseTrustProxy", () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("1"), 1);
  assert.equal(parseTrustProxy("true"), true);
  assert.equal(parseTrustProxy("loopback"), "loopback");
});
