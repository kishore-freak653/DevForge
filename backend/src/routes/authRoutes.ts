import { Router } from "express";
import {
  deleteSession,
  listSessions,
  login,
  logout,
  logoutAll,
  me,
  refresh,
  register,
} from "../controllers/authControllers.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validate.js";
import { rateLimit } from "../lib/rateLimit.js";
import { registerSchema } from "../schemas/auth.js";

// Mounted at /auth
const authRouter = Router();
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });
const refreshLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60 });

authRouter.post("/register", authLimiter, validate({ body: registerSchema }), register);
// Login validates inside the handler: malformed credentials answer 401, not 400.
authRouter.post("/login", authLimiter, login);
authRouter.post("/refresh", refreshLimiter, refresh);
authRouter.post("/logout", logout);
authRouter.get("/me", authMiddleware, me);

authRouter.get("/sessions", authMiddleware, listSessions);
authRouter.delete("/sessions/:id", authMiddleware, deleteSession);
authRouter.post("/logout-all", authMiddleware, logoutAll);

export default authRouter;
