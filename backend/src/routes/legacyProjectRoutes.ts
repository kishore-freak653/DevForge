import { Router, type Request, type Response } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { getProject, loadProject } from "../middleware/loadProject.js";
import { getBody, validate } from "../middleware/validate.js";
import { send } from "../lib/http.js";
import { createProjectSchema, updateProjectSchema, type CreateProjectInput, type UpdateProjectInput } from "../schemas/index.js";
import {
  createProjectFor,
  deleteProjectFor,
  listProjectsFor,
  toPublicProject,
  updateProjectFor,
} from "../controllers/projectController.js";

/**
 * Deprecated project CRUD paths (API.md "Legacy aliases"). Mounted at /api/project BEFORE the projects
 * router (so "get-projects" is not taken for a :projectId). Responses are the new shape plus the old keys.
 * The `Deprecation: true` header is set for all of /api/project in app.ts.
 */
const router = Router();

router.post("/create-projects", authMiddleware, validate({ body: createProjectSchema }), async (req: Request, res: Response) => {
  const project = await createProjectFor(req.userId!, getBody<CreateProjectInput>(res));
  send(res, 201, { project, createProject: project });
});

router.get("/get-projects", authMiddleware, async (req: Request, res: Response) => {
  const projects = await listProjectsFor(req.userId!);
  send(res, 200, { projects, Projects: projects });
});

router.get("/get-project/:projectId", authMiddleware, loadProject, (_req: Request, res: Response) => {
  const project = toPublicProject(getProject(res));
  send(res, 200, { project, searchProject: project });
});

router.put(
  "/update-project/:projectId",
  authMiddleware,
  loadProject,
  validate({ body: updateProjectSchema }),
  async (req: Request, res: Response) => {
    const project = await updateProjectFor(req.userId!, getProject(res).id, getBody<UpdateProjectInput>(res));
    send(res, 200, { project });
  },
);

router.delete("/delete-project/:projectId", authMiddleware, loadProject, async (req: Request, res: Response) => {
  await deleteProjectFor(req.userId!, getProject(res).id);
  send(res, 200, { deleted: true, message: "Project deleted successfully" });
});

export default router;
