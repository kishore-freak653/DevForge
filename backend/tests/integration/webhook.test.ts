import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { before, describe, test } from "node:test";
import {
  createEnvironment,
  createProject,
  createService,
  createUserAndLogin,
  db,
  eventually,
  skip,
  useTestServer,
  waitForDeployment,
  type TestClient,
} from "./setup.js";

const SECRET = "integration-webhook-secret";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const sign = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("GitHub webhook receiver", { skip }, () => {
  const ctx = useTestServer();
  let client: TestClient;
  let projectId: string;
  let autoEnvId: string;
  let repoServiceId: string;

  /** POSTs to the public receiver like GitHub does: no cookies, no Origin, raw JSON body. */
  const deliver = (
    payload: unknown,
    { event = "push", delivery = randomUUID(), signature, project = projectId }: { event?: string; delivery?: string; signature?: string; project?: string } = {},
  ) => {
    const body = JSON.stringify(payload);
    return client.request("POST", `/webhooks/github/${project}`, {
      rawBody: body,
      origin: false,
      cookies: false,
      headers: {
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": delivery,
        "X-Hub-Signature-256": signature ?? sign(body),
        "User-Agent": "GitHub-Hookshot/test",
      },
    });
  };

  const push = (overrides: Record<string, unknown> = {}) => ({
    ref: "refs/heads/main",
    after: SHA,
    deleted: false,
    head_commit: { message: "Fix the thing" },
    repository: { full_name: "Acme/Shop" },
    ...overrides,
  });

  before(async () => {
    ({ client } = await createUserAndLogin(ctx.baseUrl));
    const project = await createProject(client, { githubOwner: "acme", githubRepository: "shop", githubBranch: "main" });
    projectId = project.id;
    autoEnvId = (await createEnvironment(client, projectId, { name: "production", autoDeploy: true })).id;
    await createEnvironment(client, projectId, { name: "manual-only" });
    repoServiceId = (await createService(client, projectId, { name: "app", imageName: null, sourceType: "REPO" })).id;
    await createService(client, projectId, { name: "image-only", imageName: "redis:7" });

    const { encrypt } = await import("../../src/lib/crypto.js");
    const prisma = await db();
    await prisma.project.update({ where: { id: projectId }, data: { webhookSecret: encrypt(SECRET), autoDeploy: true } });
  });

  test("webhook status shows the configured hook (secret never returned)", async () => {
    const res = await client.get(`/api/projects/${projectId}/webhook`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.webhook, { autoDeploy: true, hasWebhook: true, githubWebhookId: null, payloadUrl: null });
    assert.ok(!res.text.includes(SECRET));
  });

  test("ping with a valid signature -> 200", async () => {
    const res = await deliver({ zen: "Keep it simple", repository: { full_name: "acme/shop" } }, { event: "ping" });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { ok: true });
  });

  test("bad or missing signature -> 401; unknown project -> 401", async () => {
    const wrongSecret = await deliver(push(), { signature: sign(JSON.stringify(push()), "wrong-secret") });
    assert.equal(wrongSecret.status, 401);
    assert.equal(wrongSecret.body.code, "UNAUTHORIZED");
    assert.equal(wrongSecret.body.error, "Invalid webhook signature");

    const tampered = await deliver(push({ ref: "refs/heads/evil" }), { signature: sign(JSON.stringify(push())) });
    assert.equal(tampered.status, 401);

    const malformed = await deliver(push(), { signature: "sha1=deadbeef" });
    assert.equal(malformed.status, 401);

    const unknown = await deliver(push(), { project: randomUUID() });
    assert.equal(unknown.status, 401);

    const prisma = await db();
    assert.equal(await prisma.deployment.count({ where: { projectId } }), 0);
  });

  test("repository mismatch -> 400", async () => {
    const res = await deliver(push({ repository: { full_name: "someone/else" } }));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "VALIDATION_ERROR");
    assert.equal(res.body.error, "Repository does not match this project");
  });

  test("push to another branch is ignored", async () => {
    const res = await deliver(push({ ref: "refs/heads/feature" }));
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { queued: [], skipped: [], reason: "ignored" });
    const prisma = await db();
    assert.equal(await prisma.deployment.count({ where: { projectId } }), 0);
  });

  test("push to the project branch queues WEBHOOK deployments for REPO services x autoDeploy envs", async () => {
    const delivery = randomUUID();
    const res = await deliver(push(), { delivery });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.body.skipped.length, 0);
    assert.equal(res.body.queued.length, 1, "only the REPO service, only the autoDeploy environment");
    const [queued] = res.body.queued;
    assert.equal(queued.serviceId, repoServiceId);
    assert.equal(queued.environmentId, autoEnvId);
    assert.equal(typeof queued.deploymentId, "string");

    const prisma = await db();
    const row = await prisma.deployment.findUnique({ where: { id: queued.deploymentId } });
    assert.ok(row);
    assert.equal(row.trigger, "WEBHOOK");
    assert.equal(row.commitSha, SHA);
    assert.equal(row.commitMessage, "Fix the thing");
    assert.equal(await prisma.webhookDelivery.count({ where: { id: delivery } }), 1);

    const done = await waitForDeployment(client, projectId, queued.deploymentId);
    assert.equal(done.status, "RUNNING");
    assert.match(done.imageTag, /:sim-[0-9a-f]{8}$/);
    assert.ok(done.events.some((e: { message: string }) => e.message === `Checked out ${SHA.slice(0, 12)}`));

    // Redelivery of the same X-GitHub-Delivery id is acknowledged but not processed again.
    const again = await deliver(push(), { delivery });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { duplicate: true });
    assert.equal(await prisma.deployment.count({ where: { projectId } }), 1);
  });

  test("a push while a deployment is active reports it as skipped", async () => {
    const prisma = await db();
    const active = await prisma.deployment.create({
      data: { status: "BUILDING", projectId, serviceId: repoServiceId, environmentId: autoEnvId },
    });
    const res = await deliver(push({ after: "fedcba9876543210fedcba9876543210fedcba98" }));
    assert.equal(res.status, 202);
    assert.equal(res.body.queued.length, 0);
    assert.equal(res.body.skipped.length, 1);
    assert.equal(res.body.skipped[0].reason, "deployment already active");
    await prisma.deployment.update({ where: { id: active.id }, data: { status: "FAILED" } });
  });

  test("project without autoDeploy ignores pushes; non-push events -> 204", async () => {
    const prisma = await db();
    await prisma.project.update({ where: { id: projectId }, data: { autoDeploy: false } });
    try {
      const res = await deliver(push({ after: "1111111111111111111111111111111111111111" }));
      assert.equal(res.status, 202);
      assert.equal(res.body.reason, "ignored");
    } finally {
      await prisma.project.update({ where: { id: projectId }, data: { autoDeploy: true } });
    }

    const issue = await deliver({ action: "opened", repository: { full_name: "acme/shop" } }, { event: "issues" });
    assert.equal(issue.status, 204);
  });

  test("disabling the webhook removes the secret: later deliveries -> 401", async () => {
    const res = await client.delete(`/api/projects/${projectId}/webhook`);
    assert.equal(res.status, 200);
    assert.equal(res.body.webhook.hasWebhook, false);
    assert.equal(res.body.webhook.autoDeploy, false);
    const prisma = await db();
    assert.equal((await prisma.project.findUnique({ where: { id: projectId } }))?.webhookSecret, null);

    const after = await deliver(push());
    assert.equal(after.status, 401);
    await eventually(async () => (await prisma.deployment.count({ where: { status: { in: ["QUEUED", "BUILDING"] } } })) === 0, 10_000, "idle");
  });
});
