import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import {
  createEnvironment,
  createProject,
  createService,
  createUserAndLogin,
  db,
  skip,
  useTestServer,
  type TestUser,
} from "./setup.js";

describe("projects and nested resources", { skip }, () => {
  const ctx = useTestServer();
  let owner: TestUser;

  before(async () => {
    owner = await createUserAndLogin(ctx.baseUrl);
  });

  test("project CRUD on /api/projects (PATCH and PUT alias), webhookSecret never exposed", async () => {
    const c = owner.client;
    const created = await c.post("/api/projects", {
      name: "  Shop  ",
      description: "   ",
      githubOwner: "acme",
      githubRepository: "shop",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.success, true);
    const project = created.body.project;
    assert.equal(project.name, "Shop", "trimmed");
    assert.equal(project.description, null, "blank description -> null");
    assert.equal(project.githubBranch, "main", "default branch");
    assert.equal(project.userId, owner.user.id);
    assert.ok(!("webhookSecret" in project));

    const invalid = await c.post("/api/projects", { name: "", githubOwner: 1 });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "VALIDATION_ERROR");
    assert.deepEqual(
      invalid.body.details.map((d: { path: string }) => d.path).sort(),
      ["githubOwner", "githubRepository", "name"],
    );

    const list = await c.get("/api/projects");
    assert.equal(list.status, 200);
    assert.ok(list.body.projects.some((p: { id: string }) => p.id === project.id));

    const one = await c.get(`/api/projects/${project.id}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.project.id, project.id);

    const patched = await c.patch(`/api/projects/${project.id}`, { description: "Online shop" });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.project.description, "Online shop");
    assert.equal(patched.body.project.name, "Shop", "partial update keeps other fields");

    const put = await c.put(`/api/projects/${project.id}`, { githubBranch: "develop" });
    assert.equal(put.status, 200);
    assert.equal(put.body.project.githubBranch, "develop");
    assert.equal(put.body.project.description, "Online shop", "PUT has partial semantics too");

    const emptyPatch = await c.patch(`/api/projects/${project.id}`, {});
    assert.equal(emptyPatch.status, 400);
    assert.equal(emptyPatch.body.code, "VALIDATION_ERROR");

    const prisma = await db();
    await prisma.project.update({ where: { id: project.id }, data: { webhookSecret: "v2:legacy:x:y:z" } });
    const withSecret = await c.get(`/api/projects/${project.id}`);
    assert.ok(!("webhookSecret" in withSecret.body.project));
    assert.ok(!withSecret.text.includes("v2:legacy"));

    const audit = await c.get(`/api/projects/${project.id}/audit-logs`);
    assert.equal(audit.status, 200);
    assert.ok(Array.isArray(audit.body.auditLogs));
    assert.ok("nextCursor" in audit.body);
    assert.ok(audit.body.auditLogs.some((a: { action: string }) => a.action === "project.create"));

    const deleted = await c.delete(`/api/projects/${project.id}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { success: true, deleted: true });
    assert.equal((await c.get(`/api/projects/${project.id}`)).status, 404);
    assert.equal(await prisma.project.count({ where: { id: project.id } }), 0);
  });

  test("audit log pagination via nextCursor", async () => {
    const c = owner.client;
    const project = await createProject(c, { name: "Paged" });
    for (const name of ["a", "b", "c"]) await createEnvironment(c, project.id, { name });
    const first = await c.get(`/api/projects/${project.id}/audit-logs?limit=2`);
    assert.equal(first.body.auditLogs.length, 2);
    assert.equal(typeof first.body.nextCursor, "string");
    const second = await c.get(`/api/projects/${project.id}/audit-logs?limit=2&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.auditLogs.length, 2);
    assert.equal(second.body.nextCursor, null);
    const ids = [...first.body.auditLogs, ...second.body.auditLogs].map((a: { id: string }) => a.id);
    assert.equal(new Set(ids).size, 4);
  });

  test("environments CRUD + duplicate name -> 409", async () => {
    const c = owner.client;
    const project = await createProject(c);
    const base = `/api/projects/${project.id}/environments`;

    const created = await c.post(base, { name: "staging" });
    assert.equal(created.status, 201);
    const env = created.body.environment;
    assert.equal(env.name, "staging");
    assert.equal(env.autoDeploy, false);

    const dup = await c.post(base, { name: "staging" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "CONFLICT");
    assert.equal(dup.body.error, "An environment with this name already exists in this project");

    const prod = await createEnvironment(c, project.id, { name: "production" });
    const renameConflict = await c.patch(`${base}/${prod.id}`, { name: "staging" });
    assert.equal(renameConflict.status, 409);
    assert.equal(renameConflict.body.error, "An environment with this name already exists in this project");

    const list = await c.get(base);
    assert.deepEqual(list.body.environments.map((e: { name: string }) => e.name), ["staging", "production"]);

    const patched = await c.patch(`${base}/${env.id}`, { autoDeploy: true });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.environment.autoDeploy, true);
    const put = await c.put(`${base}/${env.id}`, { name: "qa" });
    assert.equal(put.status, 200);
    assert.equal(put.body.environment.name, "qa");
    assert.equal(put.body.environment.autoDeploy, true);

    const bad = await c.patch(`${base}/${env.id}`, { autoDeploy: "yes" });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.details.map((d: { path: string }) => d.path), ["autoDeploy"]);

    const one = await c.get(`${base}/${env.id}`);
    assert.equal(one.body.environment.name, "qa");

    const del = await c.delete(`${base}/${env.id}`);
    assert.deepEqual(del.body, { success: true, deleted: true });
    const gone = await c.get(`${base}/${env.id}`);
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error, "Environment not found");
  });

  test("variables: stored encrypted, value never returned, duplicate key -> 409", async () => {
    const c = owner.client;
    const project = await createProject(c);
    const env = await createEnvironment(c, project.id);
    const base = `/api/projects/${project.id}/environments/${env.id}/variables`;
    const plaintext = "s3cr3t-database-password-value";

    const created = await c.post(base, { key: "DATABASE_PASSWORD", value: plaintext });
    assert.equal(created.status, 201);
    const variable = created.body.variable;
    assert.deepEqual(Object.keys(variable).sort(), ["createdAt", "environmentId", "id", "key", "updatedAt"]);
    assert.ok(!created.text.includes(plaintext));

    const prisma = await db();
    const row = await prisma.environmentVariable.findUnique({ where: { id: variable.id } });
    assert.ok(row);
    assert.ok(row.encryptedValue.startsWith("v2:"), "v2 ciphertext format");
    assert.ok(!row.encryptedValue.includes(plaintext));
    const { decrypt } = await import("../../src/lib/crypto.js");
    assert.equal(decrypt(row.encryptedValue), plaintext);

    const dup = await c.post(base, { key: "DATABASE_PASSWORD", value: "other" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, "A variable with this key already exists in this environment");

    const badKey = await c.post(base, { key: "1-BAD KEY", value: "x" });
    assert.equal(badKey.status, 400);
    assert.deepEqual(badKey.body.details.map((d: { path: string }) => d.path), ["key"]);

    const list = await c.get(base);
    assert.equal(list.status, 200);
    assert.equal(list.body.variables.length, 1);
    assert.ok(!list.text.includes(plaintext));
    assert.ok(!list.text.includes(row.encryptedValue));
    assert.ok(!("value" in list.body.variables[0]) && !("encryptedValue" in list.body.variables[0]));

    const newValue = "rotated-password-value";
    const patched = await c.patch(`${base}/${variable.id}`, { value: newValue });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.variable.key, "DATABASE_PASSWORD");
    assert.ok(!patched.text.includes(newValue));
    const updated = await prisma.environmentVariable.findUnique({ where: { id: variable.id } });
    assert.notEqual(updated!.encryptedValue, row.encryptedValue);
    assert.equal(decrypt(updated!.encryptedValue), newValue);

    const second = await c.post(base, { key: "OTHER", value: "x" });
    const renameConflict = await c.put(`${base}/${second.body.variable.id}`, { key: "DATABASE_PASSWORD" });
    assert.equal(renameConflict.status, 409);

    const missing = await c.patch(`${base}/00000000-0000-0000-0000-000000000000`, { value: "x" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "Environment variable not found");

    const del = await c.delete(`${base}/${variable.id}`);
    assert.deepEqual(del.body, { success: true, deleted: true });
    assert.equal((await c.delete(`${base}/${variable.id}`)).status, 404);

    // Audit details never carry the value.
    const audit = await prisma.auditLog.findMany({ where: { projectId: project.id } });
    const auditText = JSON.stringify(audit);
    assert.ok(!auditText.includes(plaintext) && !auditText.includes(newValue));
  });

  test("services CRUD, name and domain conflicts, normalisation", async () => {
    const c = owner.client;
    const project = await createProject(c);
    const base = `/api/projects/${project.id}/services`;

    const created = await c.post(base, {
      name: "api",
      imageName: "ghcr.io/acme/api:1",
      containerPort: 8080,
      sourceType: " repo ",
      dockerfilePath: "./docker/Dockerfile",
      buildArgs: { NEXT_PUBLIC_API_URL: "https://api.example.test" },
      domain: "API.Example.com.",
    });
    assert.equal(created.status, 201, created.text);
    const service = created.body.service;
    assert.equal(service.sourceType, "REPO");
    assert.equal(service.dockerfilePath, "docker/Dockerfile");
    assert.equal(service.buildContext, ".");
    assert.deepEqual(service.buildArgs, { NEXT_PUBLIC_API_URL: "https://api.example.test" });
    assert.equal(service.domain, "api.example.com");
    assert.equal(service.replicas, 1);
    assert.equal(service.deploymentStrategy, "ROLLING");

    const dupName = await c.post(base, { name: "api" });
    assert.equal(dupName.status, 409);
    assert.equal(dupName.body.error, "A service with this name already exists in this project");

    // Domains are globally unique (across projects).
    const otherProject = await createProject(c, { name: "Other" });
    const dupDomain = await c.post(`/api/projects/${otherProject.id}/services`, { name: "web", domain: "api.example.com" });
    assert.equal(dupDomain.status, 409);
    assert.equal(dupDomain.body.code, "CONFLICT");
    assert.equal(dupDomain.body.error, "Domain already in use");

    const web = await createService(c, project.id, { name: "web" });
    const renameConflict = await c.patch(`${base}/${web.id}`, { name: "api" });
    assert.equal(renameConflict.status, 409);
    assert.equal(renameConflict.body.error, "A service with this name already exists in this project");
    const domainConflict = await c.put(`${base}/${web.id}`, { domain: "api.example.com" });
    assert.equal(domainConflict.status, 409);
    assert.equal(domainConflict.body.error, "Domain already in use");

    const patched = await c.patch(`${base}/${service.id}`, {
      replicas: 3,
      domain: null,
      buildArgs: { NEXT_PUBLIC_API_URL: "https://new-api.example.test" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.service.replicas, 3);
    assert.equal(patched.body.service.domain, null);
    assert.equal(patched.body.service.containerPort, 8080);
    assert.deepEqual(patched.body.service.buildArgs, { NEXT_PUBLIC_API_URL: "https://new-api.example.test" });

    const put = await c.put(`${base}/${service.id}`, { healthCheckPath: "/healthz" });
    assert.equal(put.status, 200);
    assert.equal(put.body.service.healthCheckPath, "/healthz");

    const invalid = await c.patch(`${base}/${service.id}`, { containerPort: 70000, replicas: 0, sourceType: "ZIP" });
    assert.equal(invalid.status, 400);
    assert.deepEqual(
      invalid.body.details.map((d: { path: string }) => d.path).sort(),
      ["containerPort", "replicas", "sourceType"],
    );

    const list = await c.get(base);
    assert.deepEqual(list.body.services.map((s: { name: string }) => s.name), ["api", "web"]);
    assert.equal((await c.get(`${base}/${web.id}`)).body.service.name, "web");

    const del = await c.delete(`${base}/${web.id}`);
    assert.deepEqual(del.body, { success: true, deleted: true });
    const gone = await c.get(`${base}/${web.id}`);
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error, "Service not found");
  });

  test("path traversal in build paths -> 400", async () => {
    const c = owner.client;
    const project = await createProject(c);
    const base = `/api/projects/${project.id}/services`;
    const cases: [string, unknown][] = [
      ["dockerfilePath", "../../etc/passwd"],
      ["dockerfilePath", "/etc/passwd"],
      ["dockerfilePath", "C:\\Windows\\win.ini"],
      ["dockerfilePath", "."],
      ["buildContext", "../outside"],
      ["buildContext", "a/../../b"],
    ];
    for (const [field, value] of cases) {
      const res = await c.post(base, { name: `svc-${Math.random().toString(36).slice(2, 8)}`, sourceType: "REPO", [field]: value });
      assert.equal(res.status, 400, `${field}=${String(value)}: ${res.text}`);
      assert.equal(res.body.code, "VALIDATION_ERROR");
      assert.deepEqual(res.body.details.map((d: { path: string }) => d.path), [field]);
    }
    const prisma = await db();
    assert.equal(await prisma.service.count({ where: { projectId: project.id } }), 0);

    const ok = await c.post(base, { name: "ok", sourceType: "REPO", buildContext: "services/api/", dockerfilePath: "services/api/Dockerfile" });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.service.buildContext, "services/api");

    const patch = await c.patch(`${base}/${ok.body.service.id}`, { buildContext: "../.." });
    assert.equal(patch.status, 400);
  });

  test("dependencies: create, list, self/duplicate/missing, delete", async () => {
    const c = owner.client;
    const project = await createProject(c);
    const api = await createService(c, project.id, { name: "api" });
    const database = await createService(c, project.id, { name: "db", imageName: "postgres:17", containerPort: 5432 });
    const base = `/api/projects/${project.id}/services/${api.id}/dependencies`;

    const created = await c.post(base, { dependsOnServiceId: database.id });
    assert.equal(created.status, 201);
    assert.equal(created.body.dependency.serviceId, api.id);
    assert.equal(created.body.dependency.dependsOnServiceId, database.id);

    const dup = await c.post(base, { dependsOnServiceId: database.id });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, "This dependency already exists");

    const self = await c.post(base, { dependsOnServiceId: api.id });
    assert.equal(self.status, 400);
    assert.equal(self.body.details[0].path, "dependsOnServiceId");

    const missing = await c.post(base, {});
    assert.equal(missing.status, 400);

    const list = await c.get(base);
    assert.equal(list.body.dependencies.length, 1);
    assert.deepEqual(list.body.dependencies[0].dependsOnService, {
      id: database.id,
      name: "db",
      imageName: "postgres:17",
      containerPort: 5432,
    });

    const del = await c.delete(`${base}/${database.id}`);
    assert.deepEqual(del.body, { success: true, deleted: true });
    const again = await c.delete(`${base}/${database.id}`);
    assert.equal(again.status, 404);
    assert.equal(again.body.error, "Dependency not found");
  });

  test("legacy /api/project aliases: legacy keys + Deprecation header", async () => {
    const c = owner.client;
    const created = await c.post("/api/project/create-projects", { name: "Legacy", githubOwner: "acme", githubRepository: "legacy" });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("deprecation"), "true");
    assert.deepEqual(created.body.createProject, created.body.project);
    const id = created.body.project.id;

    const list = await c.get("/api/project/get-projects");
    assert.equal(list.status, 200);
    assert.equal(list.headers.get("deprecation"), "true");
    assert.deepEqual(list.body.Projects, list.body.projects);
    assert.ok(list.body.projects.some((p: { id: string }) => p.id === id));

    const one = await c.get(`/api/project/get-project/${id}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.searchProject.id, id);
    assert.deepEqual(one.body.searchProject, one.body.project);

    const updated = await c.put(`/api/project/update-project/${id}`, { name: "Legacy 2" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.project.name, "Legacy 2");

    // Nested routes under the singular prefix use the new shapes.
    const env = await c.post(`/api/project/${id}/environments`, { name: "dev" });
    assert.equal(env.status, 201);
    assert.equal(env.headers.get("deprecation"), "true");
    assert.equal(env.body.environment.name, "dev");
    const plural = await c.get(`/api/projects/${id}/environments`);
    assert.equal(plural.headers.get("deprecation"), null, "plural routes are not deprecated");

    const deleted = await c.delete(`/api/project/delete-project/${id}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.equal(deleted.body.message, "Project deleted successfully");
    assert.equal(deleted.headers.get("deprecation"), "true");
  });

  test("ids that cannot exist -> 404", async () => {
    const c = owner.client;
    const long = "x".repeat(65);
    const res = await c.get(`/api/projects/${long}`);
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "Project not found");
    const project = await createProject(c);
    const svc = await c.get(`/api/projects/${project.id}/services/${long}`);
    assert.equal(svc.status, 404);
    assert.equal(svc.body.error, "Service not found");
  });
});
