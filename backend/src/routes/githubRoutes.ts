import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import {
  callback,
  connect,
  disconnect,
  listBranches,
  listRepos,
  status,
} from "../controllers/githubController.js";

// Mounted at /api/github. /connect and /callback answer with redirects, the rest with JSON.
const githubRouter = Router();

githubRouter.use(authMiddleware);

githubRouter.get("/connect", connect);
githubRouter.get("/callback", callback);
githubRouter.get("/status", status);
githubRouter.delete("/disconnect", disconnect);
githubRouter.get("/repos", listRepos);
githubRouter.get("/repos/:owner/:repo/branches", listBranches);

export default githubRouter;
