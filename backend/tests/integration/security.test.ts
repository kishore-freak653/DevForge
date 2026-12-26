import assert from "node:assert/strict";
import http from "node:http";
import { before, describe, test } from "node:test";
import { createUserAndLogin, skip, useTestServer, type TestUser } from "./setup.js";

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

/** node:http request with exactly the given headers (fetch may add its own). */
function raw(baseUrl: string, method: string, path: string, headers: Record<string, string>, body?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, baseUrl), { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // non-JSON body
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("HTTP security", { skip }, () => {
  const ctx = useTestServer();
  let user: TestUser;
  let cookie: string;

  before(async () => {
    user = await createUserAndLogin(ctx.baseUrl);
    cookie = user.client.cookieHeader("/api/projects");
  });

  const projectBody = JSON.stringify({ name: "csrf", githubOwner: "acme", githubRepository: "csrf" });
  const json = { "Content-Type": "application/json" };

  test("CSRF: a foreign Origin is rejected with 403 FORBIDDEN (nothing created)", async () => {
    const res = await raw(ctx.baseUrl, "POST", "/api/projects", { ...json, Cookie: cookie, Origin: "https://evil.example" }, projectBody);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: "CSRF check failed", code: "FORBIDDEN" });

    // Prefix tricks do not match the allowed origin.
    const lookalike = await raw(ctx.baseUrl, "POST", "/api/projects", { ...json, Cookie: cookie, Origin: "http://localhost:3000.evil.example" }, projectBody);
    assert.equal(lookalike.status, 403);
    const nullOrigin = await raw(ctx.baseUrl, "POST", "/api/projects", { ...json, Cookie: cookie, Origin: "null" }, projectBody);
    assert.equal(nullOrigin.status, 403);
    const badReferer = await raw(ctx.baseUrl, "DELETE", "/auth/sessions/x", { Cookie: cookie, Referer: "https://evil.example/page" });
    assert.equal(badReferer.status, 403);

    const list = await user.client.get("/api/projects");
    assert.equal(list.body.projects.length, 0);
  });

  test("CSRF: a cookie without Origin/Referer is rejected with 403", async () => {
    const res = await raw(ctx.baseUrl, "POST", "/api/projects", { ...json, Cookie: cookie }, projectBody);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "FORBIDDEN");
  });

  test("CSRF: no cookie and no Origin passes the check (non-browser clients)", async () => {
    const res = await raw(ctx.baseUrl, "POST", "/auth/login", json, JSON.stringify({ email: "nobody@example.test", password: "whatever123" }));
    assert.equal(res.status, 401, "reached the handler");
    assert.equal(res.body.code, "UNAUTHORIZED");
    const project = await raw(ctx.baseUrl, "POST", "/api/projects", json, projectBody);
    assert.equal(project.status, 401, "then rejected by auth, not CSRF");
  });

  test("allowed Origin / Referer pass; safe methods are never CSRF-checked", async () => {
    const viaReferer = await raw(
      ctx.baseUrl,
      "POST",
      "/api/projects",
      { ...json, Cookie: cookie, Referer: "http://localhost:3000/projects/new" },
      projectBody,
    );
    assert.equal(viaReferer.status, 201);
    const get = await raw(ctx.baseUrl, "GET", "/api/projects", { Cookie: cookie, Origin: "https://evil.example" });
    assert.equal(get.status, 200);
  });

  test("CORS: allowed origin gets credentials headers, others get none", async () => {
    const allowed = await raw(ctx.baseUrl, "OPTIONS", "/api/projects", {
      Origin: "http://localhost:3000",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers["access-control-allow-origin"], "http://localhost:3000");
    assert.equal(allowed.headers["access-control-allow-credentials"], "true");

    const publicAllowed = await raw(ctx.baseUrl, "OPTIONS", "/api/projects", {
      Origin: "https://motorconnect.site",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    });
    assert.equal(publicAllowed.status, 204);
    assert.equal(publicAllowed.headers["access-control-allow-origin"], "https://motorconnect.site");
    assert.equal(publicAllowed.headers["access-control-allow-credentials"], "true");

    const evil = await raw(ctx.baseUrl, "OPTIONS", "/api/projects", {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "POST",
    });
    assert.equal(evil.headers["access-control-allow-origin"], undefined);
  });

  test("non-JSON bodies on /api and /auth -> 415", async () => {
    const form = await raw(
      ctx.baseUrl,
      "POST",
      "/api/projects",
      { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: "http://localhost:3000" },
      "name=x&githubOwner=a&githubRepository=b",
    );
    assert.equal(form.status, 415);
    assert.equal(form.body.code, "UNSUPPORTED_MEDIA_TYPE");

    const text = await raw(ctx.baseUrl, "POST", "/auth/login", { "Content-Type": "text/plain" }, "{}");
    assert.equal(text.status, 415);

    // Body-less unsafe requests are fine with any content type.
    const logout = await raw(ctx.baseUrl, "POST", "/auth/logout", { "Content-Type": "text/plain", "Content-Length": "0" });
    assert.equal(logout.status, 200);
  });

  test("malformed JSON -> 400 VALIDATION_ERROR", async () => {
    const res = await raw(ctx.baseUrl, "POST", "/auth/login", { ...json, Origin: "http://localhost:3000" }, '{"email": "a@b.c",');
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "Malformed JSON body", code: "VALIDATION_ERROR" });
  });

  test("oversized JSON body -> 413", async () => {
    const big = JSON.stringify({ name: "x".repeat(200 * 1024), githubOwner: "a", githubRepository: "b" });
    const res = await raw(ctx.baseUrl, "POST", "/api/projects", { ...json, Cookie: cookie, Origin: "http://localhost:3000" }, big);
    assert.equal(res.status, 413);
    assert.equal(res.body.code, "PAYLOAD_TOO_LARGE");
  });

  test("security headers on /health", async () => {
    const res = await raw(ctx.baseUrl, "GET", "/health", {});
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "ok", database: "connected" });
    assert.equal(res.headers["content-security-policy"], "default-src 'none';frame-ancestors 'none'");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    assert.equal(res.headers["cross-origin-resource-policy"], "same-site");
    assert.equal(res.headers["x-powered-by"], undefined);
    assert.equal(res.headers["strict-transport-security"], undefined, "no HSTS outside production");
  });

  test("auth cookies are httpOnly + SameSite=Lax; refresh token scoped to /auth", async () => {
    const res = await raw(ctx.baseUrl, "POST", "/auth/login", { ...json, Origin: "http://localhost:3000" }, JSON.stringify({ email: user.email, password: user.password }));
    assert.equal(res.status, 200);
    const cookies = res.headers["set-cookie"] ?? [];
    const access = cookies.find((c) => c.startsWith("access_token="));
    const refresh = cookies.find((c) => c.startsWith("refresh_token="));
    assert.ok(access && refresh);
    for (const c of [access, refresh]) {
      assert.match(c, /HttpOnly/i);
      assert.match(c, /SameSite=Lax/i);
    }
    assert.match(refresh, /Path=\/auth(;|$)/);
    assert.match(access, /Path=\/(;|$)/);
  });

  test("unknown routes -> 404 NOT_FOUND JSON", async () => {
    const res = await raw(ctx.baseUrl, "GET", "/api/does-not-exist", {});
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: "Route not found", code: "NOT_FOUND" });
    assert.match(String(res.headers["content-type"]), /application\/json/);
    const post = await raw(ctx.baseUrl, "POST", "/nope", { ...json, Origin: "http://localhost:3000" }, "{}");
    assert.equal(post.status, 404);
    assert.equal(post.body.code, "NOT_FOUND");
  });

  test("protected routes without a session -> 401 UNAUTHORIZED", async () => {
    for (const path of ["/api/projects", "/api/audit-logs", "/auth/sessions", "/api/github/status"]) {
      const res = await raw(ctx.baseUrl, "GET", path, {});
      assert.equal(res.status, 401, path);
      assert.equal(res.body.code, "UNAUTHORIZED", path);
    }
    const forged = await raw(ctx.baseUrl, "GET", "/api/projects", { Cookie: "access_token=eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0." });
    assert.equal(forged.status, 401);
  });
});
