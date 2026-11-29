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
  type TestClient,
} from "./setup.js";

interface SseMessage {
  event: string;
  id?: string;
  // Event payloads are checked field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

/** Reads SSE messages until `until(messages)` is true (or timeout); then aborts the stream. */
async function readSse(
  client: TestClient,
  path: string,
  until: (messages: SseMessage[]) => boolean,
  onReady?: () => Promise<void>,
  timeoutMs = 20_000,
): Promise<{ status: number; contentType: string | null; messages: SseMessage[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await client.fetch("GET", path, { signal: controller.signal });
  const messages: SseMessage[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  let readyHandled = false;
  try {
    const reader = response.body!.getReader();
    while (!until(messages)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (block.startsWith(":")) continue; // heartbeat
        const message: SseMessage = { event: "message", data: null };
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) message.event = line.slice(7);
          else if (line.startsWith("id: ")) message.id = line.slice(4);
          else if (line.startsWith("data: ")) message.data = JSON.parse(line.slice(6));
        }
        messages.push(message);
        if (message.event === "ready" && !readyHandled) {
          readyHandled = true;
          await onReady?.();
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return { status: response.status, contentType: response.headers.get("content-type"), messages };
}

describe("deployments", { skip }, () => {
  const ctx = useTestServer();
  let client: TestClient;
  let projectId: string;
  let environmentId: string;
  let base: string;

  before(async () => {
    ({ client } = await createUserAndLogin(ctx.baseUrl));
    const project = await createProject(client, { name: "Deploy Me" });
    projectId = project.id;
    environmentId = (await createEnvironment(client, projectId, { name: "production" })).id;
    base = `/api/projects/${projectId}/deployments`;
  });

  const deploy = (serviceId: string, extra: Record<string, unknown> = {}) =>
    client.post(base, { serviceId, environmentId, ...extra });

  test("IMAGE deploy goes QUEUED -> RUNNING with events; concurrent deploy -> 409", async () => {
    const service = await createService(client, projectId, { name: "web", imageName: "nginx:1.27", containerPort: 80 });

    const res = await deploy(service.id);
    assert.equal(res.status, 202, res.text);
    assert.equal(res.body.success, true);
    const deployment = res.body.deployment;
    assert.equal(deployment.status, "QUEUED");
    assert.equal(deployment.trigger, "MANUAL");
    assert.equal(deployment.imageTag, "nginx:1.27");
    assert.deepEqual(deployment.service, { id: service.id, name: "web" });
    assert.deepEqual(deployment.environment, { id: environmentId, name: "production" });

    const second = await deploy(service.id);
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "CONFLICT");
    assert.equal(second.body.activeDeploymentId, deployment.id);

    const done = await waitForDeployment(client, projectId, deployment.id);
    assert.equal(done.status, "RUNNING");
    const statuses = done.events
      .filter((e: { type: string }) => e.type === "STATUS_CHANGE")
      .map((e: { metadata: { status: string } }) => e.metadata.status);
    assert.deepEqual(statuses, ["QUEUED", "BUILDING", "DEPLOYING", "HEALTH_CHECK", "RUNNING"]);
    assert.ok(done.events.some((e: { type: string }) => e.type === "HEALTH_CHECK"));
    assert.ok(done.events.some((e: { type: string; message: string }) => e.type === "LOG" && e.message.includes("Pulling image nginx:1.27")));

    const list = await client.get(`${base}?serviceId=${service.id}&status=RUNNING`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.deployments.map((d: { id: string }) => d.id), [deployment.id]);
    const badStatus = await client.get(`${base}?status=BOGUS`);
    assert.equal(badStatus.status, 400);
    assert.equal(badStatus.body.code, "VALIDATION_ERROR");

    const prisma = await db();
    const audit = await prisma.auditLog.findFirst({ where: { entityId: deployment.id, action: "DEPLOYMENT_CREATED" } });
    assert.ok(audit);
  });

  test("validation: missing ids -> 400, unknown service -> 404, IMAGE without image -> 400", async () => {
    const missing = await client.post(base, {});
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.body.details.map((d: { path: string }) => d.path).sort(), ["environmentId", "serviceId"]);

    const unknown = await deploy("00000000-0000-0000-0000-000000000000");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, "Service not found");

    const noImage = await createService(client, projectId, { name: "no-image", imageName: null });
    const res = await deploy(noImage.id);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Service has no imageName; provide imageTag");
  });

  test("REPO service: simulated build stores a sim-* image tag", async () => {
    const service = await createService(client, projectId, { name: "repo-app", imageName: null, sourceType: "REPO" });
    const res = await deploy(service.id, { imageTag: "ignored:tag" });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.body.deployment.imageTag, null, "REPO deploys ignore an explicit imageTag");

    const done = await waitForDeployment(client, projectId, res.body.deployment.id);
    assert.equal(done.status, "RUNNING");
    assert.match(done.imageTag, /^devforge\/deploy-me-repo-app:sim-[0-9a-f]{8}$/);
    assert.ok(done.events.some((e: { message: string }) => e.message.startsWith("Cloning acme/demo")));
    assert.ok(done.events.some((e: { message: string }) => e.message === `Built image ${done.imageTag}`));

    const prisma = await db();
    const row = await prisma.deployment.findUnique({ where: { id: done.id } });
    assert.equal(row?.imageTag, done.imageTag);
  });

  test("SSE stream: ready event, then live events through RUNNING", async () => {
    const service = await createService(client, projectId, { name: "sse", imageName: "busybox:1" });
    const res = await deploy(service.id);
    assert.equal(res.status, 202);
    const id = res.body.deployment.id;

    const stream = await readSse(
      client,
      `${base}/${id}/stream`,
      (messages) => messages.some((m) => m.data?.type === "STATUS_CHANGE" && m.data?.metadata?.status === "RUNNING"),
    );
    assert.equal(stream.status, 200);
    assert.match(stream.contentType ?? "", /^text\/event-stream/);
    const [ready, ...events] = stream.messages;
    assert.equal(ready!.event, "ready");
    assert.equal(ready!.data.deploymentId, id);
    assert.ok(events.length > 0);
    for (const event of events) {
      assert.equal(event.data.deploymentId, id);
      assert.equal(event.id, event.data.id, "SSE id is the event id");
    }
    const ids = events.map((e) => e.data.id);
    assert.equal(new Set(ids).size, ids.length, "no duplicate deliveries");

    const missing = await client.get(`${base}/00000000-0000-0000-0000-000000000000/stream`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "NOT_FOUND");
  });

  test("events?after returns only newer events", async () => {
    const service = await createService(client, projectId, { name: "events", imageName: "busybox:1" });
    const res = await deploy(service.id);
    const done = await waitForDeployment(client, projectId, res.body.deployment.id);

    const all = await client.get(`${base}/${done.id}/events`);
    assert.equal(all.status, 200);
    assert.equal(all.body.status, "RUNNING");
    assert.ok(all.body.events.length >= 4);

    const pivot = all.body.events[1].createdAt;
    const after = await client.get(`${base}/${done.id}/events?after=${encodeURIComponent(pivot)}`);
    assert.equal(after.status, 200);
    assert.ok(after.body.events.length > 0 && after.body.events.length < all.body.events.length);
    for (const event of after.body.events) assert.ok(new Date(event.createdAt) > new Date(pivot));

    const invalid = await client.get(`${base}/${done.id}/events?after=not-a-date`);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "VALIDATION_ERROR");
  });

  test("redeploy supersedes; rollback -> ROLLBACK trigger and the replaced deployment ROLLED_BACK", async () => {
    const service = await createService(client, projectId, { name: "rollback", imageName: "app:v1" });
    const first = await waitForDeployment(client, projectId, (await deploy(service.id)).body.deployment.id);
    assert.equal(first.status, "RUNNING");

    const secondRes = await deploy(service.id, { imageTag: "app:v2" });
    assert.equal(secondRes.status, 202);
    const second = await waitForDeployment(client, projectId, secondRes.body.deployment.id);
    assert.equal(second.status, "RUNNING");
    assert.equal(second.imageTag, "app:v2");
    const firstAfter = await client.get(`${base}/${first.id}`);
    assert.equal(firstAfter.body.deployment.status, "STOPPED", "a normal redeploy stops the previous one");

    const rollback = await client.post(`${base}/${first.id}/rollback`);
    assert.equal(rollback.status, 202, rollback.text);
    assert.equal(rollback.body.deployment.trigger, "ROLLBACK");
    assert.equal(rollback.body.deployment.rolledBackFromId, first.id);
    assert.equal(rollback.body.deployment.imageTag, "app:v1");

    const rolled = await waitForDeployment(client, projectId, rollback.body.deployment.id);
    assert.equal(rolled.status, "RUNNING");
    assert.equal(rolled.configSnapshot.rollback.fromDeploymentId, first.id);
    const secondAfter = await client.get(`${base}/${second.id}`);
    assert.equal(secondAfter.body.deployment.status, "ROLLED_BACK");

    const prisma = await db();
    assert.ok(await prisma.auditLog.findFirst({ where: { entityId: rolled.id, action: "DEPLOYMENT_ROLLBACK" } }));
  });

  test("rollback to a FAILED deployment -> 400", async () => {
    const service = await createService(client, projectId, { name: "failed-target", imageName: "app:v1" });
    const prisma = await db();
    const failed = await prisma.deployment.create({
      data: { status: "FAILED", imageTag: "app:v0", projectId, serviceId: service.id, environmentId },
    });
    const res = await client.post(`${base}/${failed.id}/rollback`);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Cannot roll back to a deployment with status FAILED");
  });

  test("stop a RUNNING deployment -> STOPPED; stopping again -> 409", async () => {
    const service = await createService(client, projectId, { name: "stoppable", imageName: "app:v1" });
    const running = await waitForDeployment(client, projectId, (await deploy(service.id)).body.deployment.id);
    assert.equal(running.status, "RUNNING");

    const stop = await client.post(`${base}/${running.id}/stop`);
    assert.equal(stop.status, 200, stop.text);
    assert.equal(stop.body.success, true);
    assert.equal(stop.body.deployment.status, "STOPPED");

    const prisma = await db();
    assert.equal((await prisma.deployment.findUnique({ where: { id: running.id } }))?.status, "STOPPED");
    assert.ok(await prisma.auditLog.findFirst({ where: { entityId: running.id, action: "DEPLOYMENT_STOPPED" } }));

    const again = await client.post(`${base}/${running.id}/stop`);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "Deployment is already STOPPED");
  });

  test("configSnapshot holds env var keys, never values", async () => {
    const secret = "do-not-leak-this-value-42";
    const vars = `/api/projects/${projectId}/environments/${environmentId}/variables`;
    assert.equal((await client.post(vars, { key: "API_TOKEN", value: secret })).status, 201);
    assert.equal((await client.post(vars, { key: "LOG_LEVEL", value: "debug-not-secret-either" })).status, 201);

    const service = await createService(client, projectId, { name: "snapshot", imageName: "app:v1" });
    const done = await waitForDeployment(client, projectId, (await deploy(service.id)).body.deployment.id);
    assert.equal(done.status, "RUNNING");

    assert.deepEqual(done.configSnapshot.envVarKeys, ["API_TOKEN", "LOG_LEVEL"]);
    assert.equal(done.configSnapshot.service.id, service.id);
    assert.equal(done.configSnapshot.image, "app:v1");
    const prisma = await db();
    const row = await prisma.deployment.findUnique({ where: { id: done.id }, include: { events: true } });
    const stored = JSON.stringify(row);
    assert.ok(!stored.includes(secret), "no value in snapshot or events");
    assert.ok(!stored.includes("debug-not-secret-either"));
    assert.ok(row!.events.some((e) => e.message === "Injecting 2 environment variable(s): API_TOKEN, LOG_LEVEL"));

    await prisma.environmentVariable.deleteMany({ where: { environmentId } });
  });

  test("reconciler fails an in-progress deployment that has no job", async () => {
    const service = await createService(client, projectId, { name: "orphan", imageName: "app:v1" });
    const prisma = await db();
    const orphan = await prisma.deployment.create({
      data: { status: "BUILDING", imageTag: "app:v1", projectId, serviceId: service.id, environmentId },
    });

    const { runReconciliation } = await import("../../src/services/reconciler.js");
    const previousGrace = process.env.RECONCILE_GRACE_MS;

    // Within the grace window nothing is touched.
    process.env.RECONCILE_GRACE_MS = String(60 * 60_000);
    const untouched = await runReconciliation({ isJobActive: async () => false });
    assert.equal(untouched.interrupted, 0);
    assert.equal((await prisma.deployment.findUnique({ where: { id: orphan.id } }))?.status, "BUILDING");

    process.env.RECONCILE_GRACE_MS = "0";
    try {
      // A job that is still active keeps the deployment alive.
      const alive = await runReconciliation({ isJobActive: async () => true });
      assert.equal(alive.interrupted, 0);

      const summary = await runReconciliation({ isJobActive: async (id) => id !== orphan.id });
      assert.equal(summary.skipped, undefined);
      assert.equal(summary.interrupted, 1);
    } finally {
      if (previousGrace === undefined) delete process.env.RECONCILE_GRACE_MS;
      else process.env.RECONCILE_GRACE_MS = previousGrace;
    }

    const row = await prisma.deployment.findUnique({ where: { id: orphan.id }, include: { events: true } });
    assert.equal(row?.status, "FAILED");
    assert.ok(row!.events.some((e) => e.type === "STATUS_CHANGE" && e.message?.startsWith("Interrupted")));

    // The service+environment is free again.
    const next = await deploy(service.id);
    assert.equal(next.status, 202, next.text);
    await waitForDeployment(client, projectId, next.body.deployment.id);
  });
});
