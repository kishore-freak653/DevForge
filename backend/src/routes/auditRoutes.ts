import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validate.js";
import { auditQuerySchema } from "../schemas/index.js";
import { getMyAuditLogs } from "../controllers/auditController.js";

/** The signed-in user's audit log. Mounted at /api/audit-logs (per-project logs live in projectRoutes). */
const auditRouter = Router();

auditRouter.get("/", authMiddleware, validate({ query: auditQuerySchema }), getMyAuditLogs);

export default auditRouter;
