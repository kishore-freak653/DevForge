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
  waitForDeployment,
  type TestUser,
} from "./setup.js";

/** Every project-scoped route must answer 404 (never 403/200) to a user who does not own the project. */
describe("tenant isolation", { skip }, () => {
  const ctx = useTestServer();
  let alice: TestUser;
  let bob: TestUser;
  const ids = {} as {
    project: string;
    environment: string;
    variable: string;
    service: string;
    otherService: string;
    deployment: string;
    bobProject: string;
  };

  before(async () => {
    alice = await createUserAndLogin(ctx.baseUrl, { name: "Alice" });
    bob = await createUserAndLogin(ctx.baseUrl, { name: "Bob" });

    const project = await createProject(alice.client, { name: "Alice's project" });
    const environment = await createEnvironment(alice.client, project.id);
    const variable = await alice.client.post(`/api/projects/${project.id}/environments/${environment.id}/variables`, {
      key: "SECRET",
      value: "alice-only",
    });
    assert.equal(variable.status, 201);
    const service = await createService(alice.client, project.id, { name: "api" });
    const otherService = await createService(alice.client, project.id, { name: "db", imageName: "postgres:17" });
    const dep = await alice.client.post(`/api/projects/${project.id}/services/${service.id}/dependencies`, {
      dependsOnServiceId: otherService.id,
    });
    assert.equal(dep.status, 201);
    const deployment = await alice.client.post(`/api/projects/${project.id}/deployments`, {
      serviceId: service.id,
      environmentId: environment.id,
    });
    assert.equal(deployment.status, 202);
    await waitForDeployment(alice.client, project.id, deployment.body.deployment.id);

    const bobProject = await createProject(bob.client, { name: "Bob's project" });
    Object.assign(ids, {
      project: project.id,
      environment: environment.id,
      variable: variable.body.variable.id,
      service: service.id,
      otherService: otherService.id,
      deployment: deployment.body.deployment.id,
      bobProject: bobProject.id,
    });
  });

  const P = () => `/api/projects/${ids.project}`;
  const routes: [method: string, path: () => string, body?: () => unknown][] = [
    ["GET", () => P()],
    ["PATCH", () => P(), () => ({ name: "hijacked" })],
    ["PUT", () => P(), () => ({ name: "hijacked" })],
    ["DELETE", () => P()],
    ["GET", () => `${P()}/environments`],
    ["POST", () => `${P()}/environments`, () => ({ name: "staging" })],
    ["GET", () => `${P()}/environments/${ids.environment}`],
    ["PATCH", () => `${P()}/environments/${ids.environment}`, () => ({ name: "x" })],
    ["DELETE", () => `${P()}/environments/${ids.environment}`],
    ["GET", () => `${P()}/environments/${ids.environment}/variables`],
    ["POST", () => `${P()}/environments/${ids.environment}/variables`, () => ({ key: "X", value: "y" })],
    ["PATCH", () => `${P()}/environments/${ids.environment}/variables/${ids.variable}`, () => ({ value: "pwned" })],
    ["DELETE", () => `${P()}/environments/${ids.environment}/variables/${ids.variable}`],
    ["GET", () => `${P()}/services`],
    ["POST", () => `${P()}/services`, () => ({ name: "evil" })],
    ["GET", () => `${P()}/services/${ids.service}`],
    ["PATCH", () => `${P()}/services/${ids.service}`, () => ({ imageName: "evil:latest" })],
    ["DELETE", () => `${P()}/services/${ids.service}`],
    ["GET", () => `${P()}/services/${ids.service}/dependencies`],
    ["POST", () => `${P()}/services/${ids.otherService}/dependencies`, () => ({ dependsOnServiceId: ids.service })],
    ["DELETE", () => `${P()}/services/${ids.service}/dependencies/${ids.otherService}`],
    ["GET", () => `${P()}/deployments`],
    ["POST", () => `${P()}/deployments`, () => ({ serviceId: ids.service, environmentId: ids.environment })],
    ["GET", () => `${P()}/deployments/${ids.deployment}`],
    ["GET", () => `${P()}/deployments/${ids.deployment}/events`],
    ["GET", () => `${P()}/deployments/${ids.deployment}/stream`],
    ["POST", () => `${P()}/deployments/${ids.deployment}/rollback`],
    ["POST", () => `${P()}/deployments/${ids.deployment}/stop`],
    ["GET", () => `${P()}/webhook`],
    ["POST", () => `${P()}/webhook`],
    ["DELETE", () => `${P()}/webhook`],
    ["GET", () => `${P()}/audit-logs`],
    // Legacy aliases go through the same ownership check.
    ["GET", () => `/api/project/get-project/${ids.project}`],
    ["PUT", () => `/api/project/update-project/${ids.project}`, () => ({ name: "hijacked" })],
    ["DELETE", () => `/api/project/delete-project/${ids.project}`],
    ["GET", () => `/api/project/${ids.project}/services`],
  ];

  for (const [method, path, body] of routes) {
    test(`${method} ${path().replace(/undefined/g, ":id")} -> 404 for another user`, async () => {
      const res = await bob.client.request(method, path(), body ? { body: body() } : {});
      assert.equal(res.status, 404, `${method} ${path()} answered ${res.status}: ${res.text}`);
      assert.equal(res.body.code, "NOT_FOUND");
      assert.equal(res.body.error, "Project not found");
    });
  }

  test("nothing of Alice's was changed by Bob's requests", async () => {
    const prisma = await db();
    const project = await prisma.project.findUnique({ where: { id: ids.project } });
    assert.equal(project?.name, "Alice's project");
    assert.equal(await prisma.environment.count({ where: { projectId: ids.project } }), 1);
    assert.equal(await prisma.service.count({ where: { projectId: ids.project } }), 2);
    assert.equal(await prisma.serviceDependency.count({ where: { serviceId: ids.service } }), 1);
    assert.equal(await prisma.environmentVariable.count({ where: { environmentId: ids.environment } }), 1);
    const deployment = await prisma.deployment.findUnique({ where: { id: ids.deployment } });
    assert.equal(deployment?.status, "RUNNING");
    assert.equal(await prisma.deployment.count({ where: { projectId: ids.project } }), 1);
  });

  test("Alice's child resources are not reachable through Bob's own project", async () => {
    const B = `/api/projects/${ids.bobProject}`;
    const cases: [string, string, string, unknown?][] = [
      ["GET", `${B}/environments/${ids.environment}`, "Environment not found"],
      ["GET", `${B}/environments/${ids.environment}/variables`, "Environment not found"],
      ["GET", `${B}/services/${ids.service}`, "Service not found"],
      ["GET", `${B}/deployments/${ids.deployment}`, "Deployment not found"],
      ["GET", `${B}/deployments/${ids.deployment}/events`, "Deployment not found"],
      ["POST", `${B}/deployments/${ids.deployment}/stop`, "Deployment not found"],
      ["POST", `${B}/deployments/${ids.deployment}/rollback`, "Deployment not found"],
      ["POST", `${B}/deployments`, "Service not found", { serviceId: ids.service, environmentId: ids.environment }],
    ];
    for (const [method, path, error, body] of cases) {
      const res = await bob.client.request(method, path, body ? { body } : {});
      assert.equal(res.status, 404, `${method} ${path}: ${res.text}`);
      assert.equal(res.body.error, error, `${method} ${path}`);
    }

    // A dependency may not point at another tenant's service.
    const bobService = await createService(bob.client, ids.bobProject, { name: "bob-web" });
    const dep = await bob.client.post(`${B}/services/${bobService.id}/dependencies`, { dependsOnServiceId: ids.service });
    assert.equal(dep.status, 404);
    assert.equal(dep.body.error, "Dependency service not found in this project");
  });

  test("lists only contain the caller's own data", async () => {
    const projects = await bob.client.get("/api/projects");
    assert.equal(projects.status, 200);
    assert.deepEqual(projects.body.projects.map((p: { id: string }) => p.id), [ids.bobProject]);

    const audit = await bob.client.get("/api/audit-logs?limit=200");
    assert.equal(audit.status, 200);
    assert.ok(audit.body.auditLogs.length > 0);
    for (const entry of audit.body.auditLogs) {
      assert.equal(entry.userId, bob.user.id);
      assert.notEqual(entry.projectId, ids.project);
    }

    const deployments = await bob.client.get(`/api/projects/${ids.bobProject}/deployments`);
    assert.deepEqual(deployments.body.deployments, []);
  });
});
