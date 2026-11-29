import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { loadEnvironment, loadProject, loadService } from "../middleware/loadProject.js";
import { validate } from "../middleware/validate.js";
import {
  auditQuerySchema,
  createDependencySchema,
  createEnvironmentSchema,
  createProjectSchema,
  createServiceSchema,
  createVariableSchema,
  updateEnvironmentSchema,
  updateProjectSchema,
  updateServiceSchema,
  updateVariableSchema,
} from "../schemas/index.js";
import { createProject, deleteProject, getOneProject, listProjects, updateProject } from "../controllers/projectController.js";
import {
  createEnvironment,
  deleteEnvironment,
  getOneEnvironment,
  listEnvironments,
  updateEnvironment,
} from "../controllers/environmentController.js";
import { createVariable, deleteVariable, listVariables, updateVariable } from "../controllers/envVariableController.js";
import { createService, deleteService, getOneService, listServices, updateService } from "../controllers/serviceController.js";
import { createDependency, deleteDependency, listDependencies } from "../controllers/serviceDependencyController.js";
import { getProjectAuditLogs } from "../controllers/auditController.js";

/**
 * Projects and their nested resources (API.md "Routes"). Mounted at /api/projects and, as a deprecated
 * alias, /api/project. Order per route: auth -> load (ownership, 404) -> validate (400) -> handler.
 * PATCH is the update method; PUT is accepted as an alias on the same handler.
 */
const router = Router();

const project = [authMiddleware, loadProject];
const environment = [...project, loadEnvironment];
const service = [...project, loadService];

// Projects
router.post("/", authMiddleware, validate({ body: createProjectSchema }), createProject);
router.get("/", authMiddleware, listProjects);
router.get("/:projectId", ...project, getOneProject);
router.patch("/:projectId", ...project, validate({ body: updateProjectSchema }), updateProject);
router.put("/:projectId", ...project, validate({ body: updateProjectSchema }), updateProject);
router.delete("/:projectId", ...project, deleteProject);

// Environments
router.get("/:projectId/environments", ...project, listEnvironments);
router.post("/:projectId/environments", ...project, validate({ body: createEnvironmentSchema }), createEnvironment);
router.get("/:projectId/environments/:environmentId", ...environment, getOneEnvironment);
router.patch("/:projectId/environments/:environmentId", ...environment, validate({ body: updateEnvironmentSchema }), updateEnvironment);
router.put("/:projectId/environments/:environmentId", ...environment, validate({ body: updateEnvironmentSchema }), updateEnvironment);
router.delete("/:projectId/environments/:environmentId", ...environment, deleteEnvironment);

// Environment variables (values are write-only)
const variables = "/:projectId/environments/:environmentId/variables";
router.get(variables, ...environment, listVariables);
router.post(variables, ...environment, validate({ body: createVariableSchema }), createVariable);
router.patch(`${variables}/:variableId`, ...environment, validate({ body: updateVariableSchema }), updateVariable);
router.put(`${variables}/:variableId`, ...environment, validate({ body: updateVariableSchema }), updateVariable);
router.delete(`${variables}/:variableId`, ...environment, deleteVariable);

// Services
router.get("/:projectId/services", ...project, listServices);
router.post("/:projectId/services", ...project, validate({ body: createServiceSchema }), createService);
router.get("/:projectId/services/:serviceId", ...service, getOneService);
router.patch("/:projectId/services/:serviceId", ...service, validate({ body: updateServiceSchema }), updateService);
router.put("/:projectId/services/:serviceId", ...service, validate({ body: updateServiceSchema }), updateService);
router.delete("/:projectId/services/:serviceId", ...service, deleteService);

// Service dependencies
const dependencies = "/:projectId/services/:serviceId/dependencies";
router.get(dependencies, ...service, listDependencies);
router.post(dependencies, ...service, validate({ body: createDependencySchema }), createDependency);
router.delete(`${dependencies}/:dependsOnServiceId`, ...service, deleteDependency);

// Audit log of one project
router.get("/:projectId/audit-logs", ...project, validate({ query: auditQuerySchema }), getProjectAuditLogs);

export default router;
