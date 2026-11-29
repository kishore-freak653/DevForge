import { randomBytes } from "node:crypto";
import type { RequestHandler } from "express";
import { prisma } from "../lib/prisma.js";
import { encrypt, decrypt } from "../lib/crypto.js";
import { logAudit } from "../lib/audit.js";
import { errorMessage } from "../lib/errorInfo.js";
import { verifySignature } from "../lib/webhookSignature.js";
import { HttpError, badRequest, serviceUnavailable, unauthorized } from "../lib/http.js";
import { requireUserId } from "../middleware/auth.middleware.js";
import { getProject, type LoadedProject } from "../middleware/loadProject.js";
import { GitHubError, getAccessTokenForUser, githubRequest } from "../services/github.js";
import { createAndStartDeployment, type DeploymentHttpError } from "../services/deploymentService.js";

export { verifySignature };

/** The `webhook` object of GET/POST/DELETE /:projectId/webhook responses. */
export interface WebhookStatus {
  autoDeploy: boolean;
  hasWebhook: boolean;
  githubWebhookId: string | null;
  payloadUrl: string | null;
}

interface PushPayload {
  ref?: unknown;
  after?: unknown;
  deleted?: unknown;
  head_commit?: { message?: unknown } | null;
  repository?: { full_name?: unknown } | null;
}

interface DeployTarget {
  serviceId: string;
  serviceName: string;
  environmentId: string;
  environmentName: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getPublicApiUrl(): string | null {
  const url = process.env.PUBLIC_API_URL?.trim();
  return url ? url.replace(/\/+$/, "") : null;
}

function buildPayloadUrl(projectId: string): string | null {
  const base = getPublicApiUrl();
  return base ? `${base}/webhooks/github/${projectId}` : null;
}

function repoPath(project: Pick<LoadedProject, "githubOwner" | "githubRepository">): string {
  return `/repos/${encodeURIComponent(project.githubOwner)}/${encodeURIComponent(project.githubRepository)}`;
}

function webhookStatus(
  project: Pick<LoadedProject, "id" | "autoDeploy" | "webhookSecret" | "githubWebhookId">,
): WebhookStatus {
  return {
    autoDeploy: project.autoDeploy,
    hasWebhook: Boolean(project.webhookSecret),
    githubWebhookId: project.githubWebhookId,
    payloadUrl: buildPayloadUrl(project.id),
  };
}

const isDeploymentHttpError = (error: unknown): error is DeploymentHttpError =>
  error instanceof Error && typeof (error as { status?: unknown }).status === "number";

// Dedupe of X-GitHub-Delivery ids across processes via the WebhookDelivery table.
// Returns true when the delivery was already recorded. Only called after signature verification
// so unauthenticated callers cannot insert rows. Rows are pruned by services/maintenance.
async function markDelivery(id: string | undefined, projectId: string): Promise<boolean> {
  if (!id || typeof id !== "string") return false;
  const result = await prisma.webhookDelivery.createMany({
    data: [{ id: id.slice(0, 200), projectId }],
    skipDuplicates: true,
  });
  return result.count === 0;
}

const processingFailed = (cause: unknown) => new HttpError(500, "Unable to process webhook", { cause });

// ---------------------------------------------------------------------------
// Public receiver: POST /webhooks/github/:projectId (raw body)
// ---------------------------------------------------------------------------

/**
 * GitHub webhook receiver. Unknown project / no secret / bad signature -> 401; duplicate delivery -> 200
 * { duplicate: true }; ping -> 200 { ok: true }; other non-push events -> 204; push -> 202 { queued, skipped }.
 */
export const receiveGitHubWebhook: RequestHandler = async (req, res) => {
  const invalidSignature = () => unauthorized("Invalid webhook signature");
  const projectId = (req.params as Record<string, string | undefined>).projectId;
  if (typeof projectId !== "string" || !projectId) throw invalidSignature();

  let project: LoadedProject | null;
  try {
    project = await prisma.project.findUnique({ where: { id: projectId } });
  } catch (error) {
    throw processingFailed(error);
  }
  if (!project || !project.webhookSecret) throw invalidSignature();

  let secret: string;
  try {
    secret = decrypt(project.webhookSecret);
  } catch (error) {
    console.error("Unable to decrypt webhook secret:", error);
    throw invalidSignature();
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body : null;
  if (!rawBody || !verifySignature(rawBody, secret, req.get("x-hub-signature-256"))) {
    throw invalidSignature();
  }

  let payload: PushPayload | null;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as PushPayload | null;
  } catch {
    throw badRequest("Invalid JSON payload");
  }

  const expectedRepo = `${project.githubOwner}/${project.githubRepository}`.toLowerCase();
  const fullName = payload?.repository?.full_name;
  if (typeof fullName !== "string" || fullName.toLowerCase() !== expectedRepo) {
    throw badRequest("Repository does not match this project");
  }

  let duplicate: boolean;
  try {
    duplicate = await markDelivery(req.get("x-github-delivery"), project.id);
  } catch (error) {
    throw processingFailed(error);
  }
  if (duplicate) {
    res.status(200).json({ duplicate: true });
    return;
  }

  const event = req.get("x-github-event");
  if (event === "ping") {
    res.status(200).json({ ok: true });
    return;
  }
  if (event !== "push") {
    res.status(204).end();
    return;
  }

  const branchRef = `refs/heads/${project.githubBranch}`;
  if (!project.autoDeploy || payload?.ref !== branchRef || payload.deleted) {
    res.status(202).json({ queued: [], skipped: [], reason: "ignored" });
    return;
  }

  const sha = typeof payload.after === "string" ? payload.after : null;
  const commit = { sha, message: payload.head_commit?.message ?? "" };

  let services: { id: string; name: string }[];
  let environments: { id: string; name: string }[];
  try {
    [services, environments] = await Promise.all([
      prisma.service.findMany({ where: { projectId: project.id, sourceType: "REPO" }, select: { id: true, name: true } }),
      prisma.environment.findMany({ where: { projectId: project.id, autoDeploy: true }, select: { id: true, name: true } }),
    ]);
  } catch (error) {
    throw processingFailed(error);
  }

  const queued: (DeployTarget & { deploymentId: string | undefined })[] = [];
  const skipped: (DeployTarget & { reason: string })[] = [];

  for (const service of services) {
    for (const environment of environments) {
      const target: DeployTarget = {
        serviceId: service.id,
        serviceName: service.name,
        environmentId: environment.id,
        environmentName: environment.name,
      };
      try {
        const { deployment } = await createAndStartDeployment({
          userId: project.userId,
          projectId: project.id,
          serviceId: service.id,
          environmentId: environment.id,
          trigger: "WEBHOOK",
          commit,
        });
        queued.push({ ...target, deploymentId: deployment?.id });
      } catch (error) {
        if (isDeploymentHttpError(error) && error.status === 409) {
          skipped.push({ ...target, reason: "deployment already active" });
        } else {
          console.error("Webhook deployment failed:", error);
          skipped.push({ ...target, reason: (error instanceof Error && error.message) || "deployment failed" });
        }
      }
    }
  }

  res.status(202).json({ queued, skipped });
};

// ---------------------------------------------------------------------------
// Authenticated management: /api/projects/:projectId/webhook (authMiddleware + loadProject)
// ---------------------------------------------------------------------------

async function deleteGitHubHook(userId: string, project: LoadedProject): Promise<void> {
  if (!project.githubWebhookId) return;
  try {
    const token = await getAccessTokenForUser(userId);
    await githubRequest(token, `${repoPath(project)}/hooks/${encodeURIComponent(project.githubWebhookId)}`, {
      method: "DELETE",
    });
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return;
    throw error;
  }
}

const MANUAL_INSTRUCTIONS =
  "Could not register the webhook on GitHub automatically. Add it manually in the repository's " +
  "Settings > Webhooks using this payload URL and secret (content type application/json, push events). " +
  "The secret will not be shown again.";

/**
 * POST /:projectId/webhook (alias /:projectId/webhook/enable) -> 201
 * { success, webhook, manual, payloadUrl, secret?, instructions?, ... }. The secret is only returned
 * (once) when the hook could not be registered on GitHub and must be added by hand.
 */
export const enableWebhook: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const project = getProject(res);
  const payloadUrl = buildPayloadUrl(project.id);

  if (!payloadUrl) {
    throw serviceUnavailable(
      "PUBLIC_API_URL is not configured. GitHub must be able to reach this API over the internet " +
        "(it cannot call localhost). Expose the backend with a tunnel such as ngrok or cloudflared " +
        "and set PUBLIC_API_URL to the public https URL.",
    );
  }

  // Best-effort cleanup of a previously registered hook.
  try {
    await deleteGitHubHook(userId, project);
  } catch (error) {
    console.warn("Unable to remove previous GitHub webhook:", errorMessage(error));
  }

  const secret = randomBytes(32).toString("hex");
  let githubWebhookId: string | null = null;
  let manual = false;
  let githubError: string | null = null;

  try {
    const token = await getAccessTokenForUser(userId);
    const hook = await githubRequest<{ id?: number | string | null }>(token, `${repoPath(project)}/hooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "web",
        active: true,
        events: ["push"],
        config: { url: payloadUrl, content_type: "json", secret, insecure_ssl: "0" },
      }),
    });
    githubWebhookId = hook?.id != null ? String(hook.id) : null;
    if (!githubWebhookId) manual = true;
  } catch (error) {
    manual = true;
    githubError = error instanceof GitHubError ? error.message : "GitHub request failed";
    console.warn("GitHub webhook creation failed, falling back to manual mode:", errorMessage(error));
  }

  const updated = await prisma.project.update({
    where: { id: project.id },
    data: { webhookSecret: encrypt(secret), githubWebhookId, autoDeploy: true },
  });

  await logAudit({
    userId,
    projectId: project.id,
    action: "webhook.enable",
    entityType: "Project",
    entityId: project.id,
    details: { manual, githubWebhookId },
  });

  const webhook = webhookStatus(updated);
  const body: Record<string, unknown> = { success: true, webhook, ...webhook, manual };
  if (manual) {
    // Shown once: the user must paste it into GitHub > Settings > Webhooks.
    body.secret = secret;
    body.contentType = "application/json";
    body.events = ["push"];
    body.githubError = githubError;
    body.instructions = MANUAL_INSTRUCTIONS;
    body.message = MANUAL_INSTRUCTIONS;
  }
  res.status(201).json(body);
};

/** GET /:projectId/webhook -> { success, webhook } */
export const getWebhookStatus: RequestHandler = (_req, res) => {
  const webhook = webhookStatus(getProject(res));
  res.status(200).json({ success: true, webhook, ...webhook });
};

/** DELETE /:projectId/webhook -> { success, webhook, warning? } (GitHub cleanup failures are a warning). */
export const disableWebhook: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const project = getProject(res);

  let githubWarning: string | null = null;
  try {
    await deleteGitHubHook(userId, project);
  } catch (error) {
    githubWarning = error instanceof GitHubError ? error.message : "Unable to remove GitHub webhook";
    console.warn("Unable to delete GitHub webhook:", errorMessage(error));
  }

  const updated = await prisma.project.update({
    where: { id: project.id },
    data: { webhookSecret: null, githubWebhookId: null, autoDeploy: false },
  });

  await logAudit({
    userId,
    projectId: project.id,
    action: "webhook.disable",
    entityType: "Project",
    entityId: project.id,
    details: { githubWebhookId: project.githubWebhookId, githubWarning },
  });

  const webhook = webhookStatus(updated);
  res.status(200).json({
    success: true,
    webhook,
    ...webhook,
    ...(githubWarning ? { warning: `Webhook removed locally; GitHub: ${githubWarning}` } : {}),
  });
};
