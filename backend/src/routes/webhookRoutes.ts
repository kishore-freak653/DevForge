import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { loadProject } from "../middleware/loadProject.js";
import {
  disableWebhook,
  enableWebhook,
  getWebhookStatus,
  receiveGitHubWebhook,
} from "../controllers/webhookController.js";

/** Public GitHub receiver. Mounted at "/webhooks" with express.raw() BEFORE express.json(). */
export const webhookPublicRouter = Router();
webhookPublicRouter.post("/github/:projectId", receiveGitHubWebhook);

/** Authenticated management. Mounted at "/api/projects" (and the legacy "/api/project"). */
const webhookRouter = Router();
const scoped = [authMiddleware, loadProject];

webhookRouter.post("/:projectId/webhook", ...scoped, enableWebhook);
webhookRouter.post("/:projectId/webhook/enable", ...scoped, enableWebhook);
webhookRouter.get("/:projectId/webhook", ...scoped, getWebhookStatus);
webhookRouter.delete("/:projectId/webhook", ...scoped, disableWebhook);

export default webhookRouter;
