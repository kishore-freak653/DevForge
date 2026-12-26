import { test } from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";
import {
  auditQuerySchema,
  createDependencySchema,
  createDeploymentSchema,
  createEnvironmentSchema,
  createProjectSchema,
  createServiceSchema,
  createVariableSchema,
  deploymentEventsQuerySchema,
  idSchema,
  listDeploymentsQuerySchema,
  loginSchema,
  projectParamsSchema,
  registerSchema,
  updateEnvironmentSchema,
  updateProjectSchema,
  updateServiceSchema,
  updateVariableSchema,
} from "../src/schemas/index.js";

function ok<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  assert.ok(result.success, `expected success for ${JSON.stringify(input)}: ${result.error?.message}`);
  return result.data;
}

function fails(schema: z.ZodType, input: unknown, messagePart?: string) {
  const result = schema.safeParse(input);
  assert.equal(result.success, false, `expected failure for ${JSON.stringify(input)}`);
  if (messagePart) {
    const messages = result.error!.issues.map((i) => i.message).join(" | ");
    assert.ok(messages.includes(messagePart), `"${messages}" should include "${messagePart}"`);
  }
}

test("common: ids and params", () => {
  ok(idSchema, "abc");
  fails(idSchema, "");
  fails(idSchema, "x".repeat(65));
  fails(idSchema, 5);
  assert.deepEqual(ok(projectParamsSchema, { projectId: "p1" }), { projectId: "p1" });
});

test("auth: register", () => {
  assert.deepEqual(ok(registerSchema, { name: "  Ann ", email: " a@b.c ", password: "12345678" }), {
    name: "Ann",
    email: "a@b.c",
    password: "12345678",
  });
  fails(registerSchema, {});
  fails(registerSchema, { name: "   ", email: "a@b.c", password: "12345678" }, "Name must be 1 to 100");
  fails(registerSchema, { name: "x".repeat(101), email: "a@b.c", password: "12345678" });
  fails(registerSchema, { name: "A", email: "x".repeat(255), password: "12345678" }, "254");
  fails(registerSchema, { name: "A", email: "a@b.c", password: "1234567" }, "8 to 128");
  fails(registerSchema, { name: "A", email: "a@b.c", password: "x".repeat(129) });
  ok(registerSchema, { name: "A", email: "a@b.c", password: "x".repeat(128) });
  fails(registerSchema, { name: 1, email: "a@b.c", password: "12345678" });
});

test("auth: login", () => {
  assert.equal(ok(loginSchema, { email: " a@b.c ", password: "p" }).email, "a@b.c");
  fails(loginSchema, { email: "", password: "p" });
  fails(loginSchema, { email: "a@b.c" });
  fails(loginSchema, { email: "a@b.c", password: "x".repeat(129) });
});

test("project: create", () => {
  const base = { name: " App ", githubOwner: "o", githubRepository: "r" };
  assert.deepEqual(ok(createProjectSchema, base), { name: "App", githubOwner: "o", githubRepository: "r" });
  assert.equal(ok(createProjectSchema, { ...base, description: "   " }).description, null);
  assert.equal(ok(createProjectSchema, { ...base, description: null }).description, null);
  assert.equal(ok(createProjectSchema, { ...base, description: " d " }).description, "d");
  fails(createProjectSchema, { ...base, description: "x".repeat(501) }, "500");
  fails(createProjectSchema, { name: "App", githubOwner: "o" });
  fails(createProjectSchema, { ...base, name: "  " }, "name cannot be empty");
  fails(createProjectSchema, { ...base, name: "x".repeat(101) }, "at most 100");
  fails(createProjectSchema, { ...base, githubOwner: "x".repeat(101) });
  ok(createProjectSchema, { ...base, githubBranch: "x".repeat(255) });
  fails(createProjectSchema, { ...base, githubBranch: "x".repeat(256) });
  fails(createProjectSchema, { ...base, githubBranch: "" });
  fails(createProjectSchema, { ...base, githubBranch: null });
  fails(createProjectSchema, { ...base, name: 5 }, "name must be a string");
  // unknown keys are stripped
  assert.equal("userId" in ok(createProjectSchema, { ...base, userId: "x" }), false);
});

test("project: update", () => {
  assert.deepEqual(ok(updateProjectSchema, { name: " n " }), { name: "n" });
  assert.deepEqual(ok(updateProjectSchema, { description: null }), { description: null });
  fails(updateProjectSchema, {}, "at least one");
  fails(updateProjectSchema, { unknown: 1 }, "at least one");
  fails(updateProjectSchema, { name: "" });
});

test("environment", () => {
  assert.deepEqual(ok(createEnvironmentSchema, { name: " prod " }), { name: "prod" });
  assert.deepEqual(ok(createEnvironmentSchema, { name: "prod", autoDeploy: true }), { name: "prod", autoDeploy: true });
  fails(createEnvironmentSchema, {});
  fails(createEnvironmentSchema, { name: "  " });
  fails(createEnvironmentSchema, { name: "p", autoDeploy: "yes" }, "autoDeploy must be a boolean");
  assert.deepEqual(ok(updateEnvironmentSchema, { autoDeploy: false }), { autoDeploy: false });
  fails(updateEnvironmentSchema, {}, "at least one of: name, autoDeploy");
  fails(updateEnvironmentSchema, { name: "" });
  fails(updateEnvironmentSchema, { name: null });
});

test("variable", () => {
  assert.deepEqual(ok(createVariableSchema, { key: " API_KEY ", value: "" }), { key: "API_KEY", value: "" });
  ok(createVariableSchema, { key: "_x1", value: " v " });
  fails(createVariableSchema, { key: "1ABC", value: "v" }, "letters, numbers, and underscores");
  fails(createVariableSchema, { key: "A-B", value: "v" });
  fails(createVariableSchema, { key: "", value: "v" }, "required");
  fails(createVariableSchema, { key: "A" });
  fails(createVariableSchema, { key: "A", value: 1 });
  assert.deepEqual(ok(updateVariableSchema, { value: "x" }), { value: "x" });
  fails(updateVariableSchema, {}, "Provide a key or value");
  fails(updateVariableSchema, { key: "bad key" });
  fails(updateVariableSchema, { value: null });
});

test("service: create basics", () => {
  const out = ok(createServiceSchema, { name: " api " });
  assert.equal(out.name, "api");
  assert.equal(out.imageName, null);
  assert.equal(out.containerPort, undefined);
  assert.equal(ok(createServiceSchema, { name: "a", imageName: " nginx " }).imageName, "nginx");
  assert.equal(ok(createServiceSchema, { name: "a", imageName: "  " }).imageName, null);
  fails(createServiceSchema, {});
  fails(createServiceSchema, { name: " " });
  for (const port of [1, 65535]) ok(createServiceSchema, { name: "a", containerPort: port });
  assert.equal(ok(createServiceSchema, { name: "a", containerPort: null }).containerPort, null);
  for (const port of [0, 65536, 80.5, "80"]) fails(createServiceSchema, { name: "a", containerPort: port }, "Container port");
  ok(createServiceSchema, { name: "a", replicas: 3 });
  for (const r of [0, -1, 1.5, "2", null]) fails(createServiceSchema, { name: "a", replicas: r }, "Replicas");
  assert.equal(ok(createServiceSchema, { name: "a", deploymentStrategy: "  " }).deploymentStrategy, undefined);
  assert.equal(ok(createServiceSchema, { name: "a", deploymentStrategy: " BLUE " }).deploymentStrategy, "BLUE");
  fails(createServiceSchema, { name: "a", healthCheckEnabled: "true" }, "healthCheckEnabled");
});

test("service: build and routing fields", () => {
  assert.equal(ok(createServiceSchema, { name: "a", sourceType: " repo " }).sourceType, "REPO");
  fails(createServiceSchema, { name: "a", sourceType: "git" }, "sourceType must be IMAGE or REPO");
  fails(createServiceSchema, { name: "a", sourceType: 1 }, "sourceType must be IMAGE or REPO");

  assert.equal(ok(createServiceSchema, { name: "a", dockerfilePath: "docker/Dockerfile" }).dockerfilePath, "docker/Dockerfile");
  assert.equal(ok(createServiceSchema, { name: "a", buildContext: "." }).buildContext, ".");
  assert.equal(ok(createServiceSchema, { name: "a", buildContext: "app/" }).buildContext, "app");
  assert.deepEqual(
    ok(createServiceSchema, { name: "a", buildArgs: { NEXT_PUBLIC_API_URL: "https://api.example.test" } }).buildArgs,
    { NEXT_PUBLIC_API_URL: "https://api.example.test" },
  );
  fails(createServiceSchema, { name: "a", buildArgs: { ACCESS_TOKEN: "placeholder" } }, "must not identify secrets");
  fails(createServiceSchema, { name: "a", buildArgs: { PUBLIC_VALUE: 1 } }, "expected string");
  fails(updateServiceSchema, { buildArgs: { PRIVATE_KEY: "placeholder" } }, "must not identify secrets");
  fails(createServiceSchema, { name: "a", dockerfilePath: "." }, "must point to a file");
  for (const bad of ["../x", "/abs", "C:/x", "a\\b", "~/x", "", null, "x".repeat(256)]) {
    fails(createServiceSchema, { name: "a", buildContext: bad }, "relative path inside the repository");
  }

  assert.equal(ok(createServiceSchema, { name: "a", healthCheckPath: " /health " }).healthCheckPath, "/health");
  ok(createServiceSchema, { name: "a", healthCheckPath: "/" });
  for (const bad of ["health", "//x", "/a b", "/a\\b", "", "/" + "x".repeat(255), null]) {
    fails(createServiceSchema, { name: "a", healthCheckPath: bad }, "healthCheckPath");
  }

  assert.equal(ok(createServiceSchema, { name: "a", domain: " App.Example.COM. " }).domain, "app.example.com");
  assert.equal(ok(createServiceSchema, { name: "a", domain: null }).domain, null);
  assert.equal(ok(createServiceSchema, { name: "a", domain: "  " }).domain, null);
  assert.equal(ok(createServiceSchema, { name: "a" }).domain, undefined);
  fails(createServiceSchema, { name: "a", domain: 5 }, "hostname or null");
  for (const bad of ["localhost", "-a.com", "a_b.com", "a..com", `${"a".repeat(64)}.com`]) {
    fails(createServiceSchema, { name: "a", domain: bad }, "valid hostname");
  }
});

test("service: update", () => {
  assert.deepEqual(ok(updateServiceSchema, { domain: null }), { domain: null });
  assert.deepEqual(ok(updateServiceSchema, { imageName: null }), { imageName: null });
  assert.deepEqual(ok(updateServiceSchema, { containerPort: null }), { containerPort: null });
  fails(updateServiceSchema, {}, "at least one service field");
  fails(updateServiceSchema, { name: "" }, "Service name cannot be empty");
  fails(updateServiceSchema, { deploymentStrategy: " " }, "Deployment strategy cannot be empty");
  fails(updateServiceSchema, { imageName: 5 }, "imageName must be a string or null");
  fails(updateServiceSchema, { replicas: null });
});

test("dependency", () => {
  ok(createDependencySchema, { dependsOnServiceId: "s2" });
  fails(createDependencySchema, {});
  fails(createDependencySchema, { dependsOnServiceId: "" });
  fails(createDependencySchema, { dependsOnServiceId: 1 });
});

test("deployment: create", () => {
  assert.deepEqual(ok(createDeploymentSchema, { serviceId: "s", environmentId: "e" }), { serviceId: "s", environmentId: "e" });
  assert.equal(ok(createDeploymentSchema, { serviceId: "s", environmentId: "e", imageTag: null }).imageTag, null);
  assert.equal(ok(createDeploymentSchema, { serviceId: "s", environmentId: "e", imageTag: "v1" }).imageTag, "v1");
  fails(createDeploymentSchema, { serviceId: "s" });
  fails(createDeploymentSchema, { serviceId: "", environmentId: "e" });
  fails(createDeploymentSchema, { serviceId: "s", environmentId: "e", imageTag: 1 }, "imageTag must be a string");
});

test("deployment: list query", () => {
  assert.deepEqual(ok(listDeploymentsQuerySchema, {}), { limit: 20 });
  const q = ok(listDeploymentsQuerySchema, { serviceId: "s", environmentId: "", status: "RUNNING", limit: "500" });
  assert.equal(q.serviceId, "s");
  assert.equal(q.environmentId, undefined);
  assert.equal(q.status, "RUNNING");
  assert.equal(q.limit, 100);
  assert.equal(ok(listDeploymentsQuerySchema, { limit: "5" }).limit, 5);
  assert.equal(ok(listDeploymentsQuerySchema, { serviceId: ["a", "b"] }).serviceId, undefined);
  for (const bad of ["0", "-1", "1.5", "abc", "", "5x"]) fails(listDeploymentsQuerySchema, { limit: bad }, "limit");
  fails(listDeploymentsQuerySchema, { status: "running" }, "status must be one of");
});

test("deployment: events query", () => {
  assert.equal(ok(deploymentEventsQuerySchema, {}).after, undefined);
  const after = ok(deploymentEventsQuerySchema, { after: "2026-01-01T00:00:00.000Z" }).after;
  assert.ok(after instanceof Date);
  assert.equal(after.toISOString(), "2026-01-01T00:00:00.000Z");
  fails(deploymentEventsQuerySchema, { after: "nope" }, "after must be an ISO date");
});

test("audit query", () => {
  assert.deepEqual(ok(auditQuerySchema, {}), { limit: 50 });
  assert.equal(ok(auditQuerySchema, { limit: "1000" }).limit, 200);
  assert.equal(ok(auditQuerySchema, { limit: "10abc" }).limit, 10); // parseInt semantics, as before
  assert.equal(ok(auditQuerySchema, { cursor: "c1" }).cursor, "c1");
  assert.equal(ok(auditQuerySchema, { cursor: "" }).cursor, undefined);
  for (const bad of ["0", "abc", ""]) fails(auditQuerySchema, { limit: bad }, "limit must be a positive integer");
});
