import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import {
  HttpError,
  asyncHandler,
  badRequest,
  conflict,
  forbidden,
  isUniqueViolation,
  notFound,
  send,
  serviceUnavailable,
  unauthorized,
} from "../src/lib/http.js";
import { errorHandler, notFoundHandler, toErrorResponse } from "../src/middleware/errorHandler.js";
import { getBody, getQuery, validate } from "../src/middleware/validate.js";

interface FakeRes {
  statusCode: number;
  body: unknown;
  headersSent: boolean;
  locals: Record<string, unknown>;
  status(code: number): FakeRes;
  json(body: unknown): FakeRes;
}

function fakeRes(): FakeRes {
  return {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    locals: {},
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

const fakeReq = (extra: Record<string, unknown> = {}) =>
  ({ method: "GET", originalUrl: "/x", url: "/x", params: {}, query: {}, ...extra }) as unknown as Request;

function handle(err: unknown) {
  const res = fakeRes();
  let forwarded: unknown;
  const originalError = console.error;
  console.error = () => {};
  try {
    errorHandler(err, fakeReq(), res as unknown as Response, ((e: unknown) => (forwarded = e)) as NextFunction);
  } finally {
    console.error = originalError;
  }
  return { res, forwarded };
}

test("HttpError helpers carry status and code", () => {
  const cases: Array<[HttpError, number, string]> = [
    [badRequest("bad"), 400, "VALIDATION_ERROR"],
    [unauthorized(), 401, "UNAUTHORIZED"],
    [forbidden(), 403, "FORBIDDEN"],
    [notFound("Project not found"), 404, "NOT_FOUND"],
    [conflict("dup"), 409, "CONFLICT"],
    [serviceUnavailable(), 503, "SERVICE_UNAVAILABLE"],
  ];
  for (const [error, status, code] of cases) {
    assert.ok(error instanceof Error);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
  }
  assert.equal(new HttpError(429, "slow").code, "RATE_LIMITED");
});

test("errorHandler: HttpError with details and extra", () => {
  let { res } = handle(notFound("Project not found"));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { error: "Project not found", code: "NOT_FOUND" });

  ({ res } = handle(conflict("Service already has an active deployment", { activeDeploymentId: "d1" })));
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, { error: "Service already has an active deployment", code: "CONFLICT", activeDeploymentId: "d1" });

  ({ res } = handle(badRequest("Nope", [{ path: "a", message: "m" }])));
  assert.deepEqual(res.body, { error: "Nope", code: "VALIDATION_ERROR", details: [{ path: "a", message: "m" }] });

  // extra cannot override error/code
  const tricky = new HttpError(409, "real", { extra: { error: "fake", code: "INTERNAL" } });
  assert.deepEqual(toErrorResponse(tricky).body, { error: "real", code: "CONFLICT" });
});

test("errorHandler: ZodError -> 400 with dotted paths", () => {
  const schema = z.object({ a: z.object({ b: z.string() }), list: z.array(z.number()) });
  const result = schema.safeParse({ a: { b: 1 }, list: ["x"] });
  assert.equal(result.success, false);
  const { res } = handle(result.error);
  assert.equal(res.statusCode, 400);
  const body = res.body as { error: string; code: string; details: Array<{ path: string; message: string }> };
  assert.equal(body.error, "Invalid request body");
  assert.equal(body.code, "VALIDATION_ERROR");
  assert.deepEqual(body.details.map((d) => d.path).sort(), ["a.b", "list.0"]);
  assert.ok(body.details.every((d) => typeof d.message === "string" && d.message));
});

test("errorHandler: Prisma known errors", () => {
  let { res } = handle(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["name"] } }));
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, { error: "Resource already exists", code: "CONFLICT" });

  ({ res } = handle(Object.assign(new Error("Record not found"), { code: "P2025" })));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { error: "Resource not found", code: "NOT_FOUND" });

  ({ res } = handle(Object.assign(new Error("FK"), { code: "P2003" })));
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Internal server error", code: "INTERNAL" });
});

test("isUniqueViolation matches field in meta or message", () => {
  const err = Object.assign(new Error("x"), { code: "P2002", meta: { target: ["domain"] } });
  assert.equal(isUniqueViolation(err), true);
  assert.equal(isUniqueViolation(err, "domain"), true);
  assert.equal(isUniqueViolation(err, "name"), false);
  assert.equal(isUniqueViolation(new Error("x")), false);
});

test("errorHandler: body-parser errors", () => {
  let { res } = handle(Object.assign(new SyntaxError("Unexpected token"), { type: "entity.parse.failed", status: 400, expose: true }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: "Malformed JSON body", code: "VALIDATION_ERROR" });

  ({ res } = handle(Object.assign(new Error("request entity too large"), { type: "entity.too.large", status: 413, expose: true })));
  assert.equal(res.statusCode, 413);
  assert.deepEqual(res.body, { error: "Request body too large", code: "PAYLOAD_TOO_LARGE" });

  ({ res } = handle(Object.assign(new Error("unsupported charset"), { type: "charset.unsupported", status: 415, expose: true })));
  assert.equal(res.statusCode, 415);
  assert.equal((res.body as { code: string }).code, "UNSUPPORTED_MEDIA_TYPE");
});

test("errorHandler: unknown errors are 500 without leaking", () => {
  const { res } = handle(new Error("secret db password in message"));
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Internal server error", code: "INTERNAL" });
  // non-exposed status errors are not trusted either
  assert.equal(toErrorResponse(Object.assign(new Error("x"), { status: 400 })).status, 500);
  assert.equal(toErrorResponse("a string").status, 500);
  assert.equal(toErrorResponse(null).status, 500);
});

test("errorHandler: forwards when headers already sent", () => {
  const res = fakeRes();
  res.headersSent = true;
  const err = new Error("late");
  let forwarded: unknown;
  errorHandler(err, fakeReq(), res as unknown as Response, ((e: unknown) => (forwarded = e)) as NextFunction);
  assert.equal(forwarded, err);
  assert.equal(res.body, undefined);
});

test("notFoundHandler", () => {
  const res = fakeRes();
  notFoundHandler(fakeReq(), res as unknown as Response, () => {});
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { error: "Route not found", code: "NOT_FOUND" });
});

test("send adds success: true", () => {
  const res = fakeRes();
  send(res as unknown as Response, 201, { project: { id: "p" } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { success: true, project: { id: "p" } });
});

test("validate stores parsed values in res.locals and forwards errors", () => {
  const mw = validate({
    body: z.object({ name: z.string().trim().min(1) }),
    query: z.object({ limit: z.coerce.number().default(20) }),
  });

  const res = fakeRes();
  const calls: unknown[] = [];
  const lastNext = (): unknown => calls[calls.length - 1];
  mw(fakeReq({ body: { name: " x ", extra: 1 }, query: {} }), res as unknown as Response, ((e?: unknown) => void calls.push(e)) as NextFunction);
  assert.equal(calls.length, 1);
  assert.equal(lastNext(), undefined);
  assert.deepEqual(getBody(res as unknown as Response), { name: "x" });
  assert.deepEqual(getQuery(res as unknown as Response), { limit: 20 });

  const res2 = fakeRes();
  mw(fakeReq({ body: undefined, query: {} }), res2 as unknown as Response, ((e?: unknown) => void calls.push(e)) as NextFunction);
  const err2 = lastNext();
  assert.ok(err2 instanceof HttpError);
  const { status, body } = toErrorResponse(err2);
  assert.equal(status, 400);
  assert.equal(body.error, "Invalid request body");
  assert.equal(body.code, "VALIDATION_ERROR");
  assert.deepEqual(body.details?.map((d) => d.path), ["name"]);

  const res3 = fakeRes();
  mw(fakeReq({ body: { name: "x" }, query: { limit: "abc" } }), res3 as unknown as Response, ((e?: unknown) => void calls.push(e)) as NextFunction);
  assert.equal((lastNext() as HttpError).message, "Invalid query parameters");
});

test("asyncHandler forwards rejections and sync throws", async () => {
  const boom = new Error("boom");
  let got: unknown;
  const next = ((e: unknown) => (got = e)) as NextFunction;
  asyncHandler(async () => {
    throw boom;
  })(fakeReq(), fakeRes() as unknown as Response, next);
  await new Promise((r) => setImmediate(r));
  assert.equal(got, boom);

  got = undefined;
  asyncHandler(() => {
    throw boom;
  })(fakeReq(), fakeRes() as unknown as Response, next);
  assert.equal(got, boom);
});
