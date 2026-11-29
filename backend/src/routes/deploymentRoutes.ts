import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { loadProject } from "../middleware/loadProject.js";
import { validate } from "../middleware/validate.js";
import {
  createDeploymentSchema,
  deploymentEventsQuerySchema,
  listDeploymentsQuerySchema,
} from "../schemas/deployment.js";
import {
  createDeployment,
  getDeploymentEvents,
  getDeployments,
  getOneDeployment,
  rollbackDeployment,
  stopDeploymentHandler,
  streamDeploymentEvents,
} from "../controllers/deploymentController.js";

// Mounted at /api/projects (and the legacy /api/project).
const router = Router();
const scoped = [authMiddleware, loadProject];

router.post("/:projectId/deployments", ...scoped, validate({ body: createDeploymentSchema }), createDeployment);
router.get("/:projectId/deployments", ...scoped, validate({ query: listDeploymentsQuerySchema }), getDeployments);
router.get("/:projectId/deployments/:deploymentId", ...scoped, getOneDeployment);
router.get(
  "/:projectId/deployments/:deploymentId/events",
  ...scoped,
  validate({ query: deploymentEventsQuerySchema }),
  getDeploymentEvents,
);
router.get("/:projectId/deployments/:deploymentId/stream", ...scoped, streamDeploymentEvents);
router.post("/:projectId/deployments/:deploymentId/rollback", ...scoped, rollbackDeployment);
router.post("/:projectId/deployments/:deploymentId/stop", ...scoped, stopDeploymentHandler);

export default router;
