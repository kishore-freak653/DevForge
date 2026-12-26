import { api, projectPath } from "./api";
import { unwrapCursor, unwrapDeleted, unwrapList, unwrapMerged, unwrapOne } from "./unwrap";
import type {
  AuditLog,
  Deployment,
  DeploymentEvent,
  EnvVariable,
  Environment,
  GithubBranch,
  GithubRepo,
  GithubStatus,
  Project,
  Service,
  ServiceDependency,
  ServiceSourceType,
  Session,
  WebhookEnableResult,
  WebhookStatus,
} from "./types";

// ---- Projects ----
export async function listProjects(): Promise<Project[]> {
  const { data } = await api.get("/api/projects");
  return unwrapList<Project>(data, "projects", "Projects");
}

export async function getProject(id: string): Promise<Project | null> {
  const { data } = await api.get(projectPath(id));
  return unwrapOne<Project>(data, "project", "searchProject");
}

export interface ProjectInput {
  name: string;
  description?: string;
  githubOwner: string;
  githubRepository: string;
  githubBranch?: string;
}

export async function createProject(input: ProjectInput): Promise<Project | null> {
  const { data } = await api.post("/api/projects", input);
  return unwrapOne<Project>(data, "project", "createProject");
}

export async function updateProject(id: string, input: Partial<ProjectInput>): Promise<Project | null> {
  const { data } = await api.patch(projectPath(id), input);
  return unwrapOne<Project>(data, "project", "updateProject");
}

export async function deleteProject(id: string): Promise<boolean> {
  const { data } = await api.delete(projectPath(id));
  return unwrapDeleted(data);
}

// ---- Environments ----
export async function listEnvironments(projectId: string): Promise<Environment[]> {
  const { data } = await api.get(`${projectPath(projectId)}/environments`);
  return unwrapList<Environment>(data, "environments");
}

export async function createEnvironment(
  projectId: string,
  name: string,
  opts: { autoDeploy?: boolean } = {},
): Promise<Environment | null> {
  const { data } = await api.post(`${projectPath(projectId)}/environments`, { name, ...opts });
  return unwrapOne<Environment>(data, "environment");
}

export async function updateEnvironment(
  projectId: string,
  envId: string,
  input: string | { name?: string; autoDeploy?: boolean },
) {
  const body = typeof input === "string" ? { name: input } : input;
  const { data } = await api.patch(`${projectPath(projectId)}/environments/${envId}`, body);
  return unwrapOne<Environment>(data, "environment");
}

export async function deleteEnvironment(projectId: string, envId: string): Promise<boolean> {
  const { data } = await api.delete(`${projectPath(projectId)}/environments/${envId}`);
  return unwrapDeleted(data);
}

// ---- Variables ----
const varsPath = (projectId: string, envId: string) => `${projectPath(projectId)}/environments/${envId}/variables`;

export async function listVariables(projectId: string, envId: string): Promise<EnvVariable[]> {
  const { data } = await api.get(varsPath(projectId, envId));
  return unwrapList<EnvVariable>(data, "variables");
}

export async function createVariable(projectId: string, envId: string, key: string, value: string) {
  const { data } = await api.post(varsPath(projectId, envId), { key, value });
  return unwrapOne<EnvVariable>(data, "variable");
}

export async function updateVariable(
  projectId: string,
  envId: string,
  variableId: string,
  input: { key?: string; value?: string },
) {
  const { data } = await api.patch(`${varsPath(projectId, envId)}/${variableId}`, input);
  return unwrapOne<EnvVariable>(data, "variable");
}

export async function deleteVariable(projectId: string, envId: string, variableId: string): Promise<boolean> {
  const { data } = await api.delete(`${varsPath(projectId, envId)}/${variableId}`);
  return unwrapDeleted(data);
}

// ---- Services ----
export interface ServiceInput {
  name: string;
  sourceType?: ServiceSourceType;
  imageName?: string | null;
  dockerfilePath?: string;
  buildContext?: string;
  buildArgs?: Record<string, string>;
  healthCheckPath?: string;
  domain?: string | null;
  containerPort?: number;
  replicas?: number;
  deploymentStrategy?: string;
  healthCheckEnabled?: boolean;
}

export async function listServices(projectId: string): Promise<Service[]> {
  const { data } = await api.get(`${projectPath(projectId)}/services`);
  return unwrapList<Service>(data, "services");
}

export async function createService(projectId: string, input: ServiceInput) {
  const { data } = await api.post(`${projectPath(projectId)}/services`, input);
  return unwrapOne<Service>(data, "service");
}

export async function updateService(projectId: string, serviceId: string, input: Partial<ServiceInput>) {
  const { data } = await api.patch(`${projectPath(projectId)}/services/${serviceId}`, input);
  return unwrapOne<Service>(data, "service");
}

export async function deleteService(projectId: string, serviceId: string): Promise<boolean> {
  const { data } = await api.delete(`${projectPath(projectId)}/services/${serviceId}`);
  return unwrapDeleted(data);
}

// ---- Dependencies ----
export async function listDependencies(projectId: string, serviceId: string): Promise<ServiceDependency[]> {
  const { data } = await api.get(`${projectPath(projectId)}/services/${serviceId}/dependencies`);
  return unwrapList<ServiceDependency>(data, "dependencies");
}

export async function addDependency(projectId: string, serviceId: string, dependsOnServiceId: string) {
  const { data } = await api.post(`${projectPath(projectId)}/services/${serviceId}/dependencies`, { dependsOnServiceId });
  return unwrapOne<ServiceDependency>(data, "dependency");
}

export async function removeDependency(
  projectId: string,
  serviceId: string,
  dependsOnServiceId: string,
): Promise<boolean> {
  const { data } = await api.delete(`${projectPath(projectId)}/services/${serviceId}/dependencies/${dependsOnServiceId}`);
  return unwrapDeleted(data);
}

// ---- Deployments ----
export async function listDeployments(
  projectId: string,
  filters: { serviceId?: string; environmentId?: string; status?: string } = {},
): Promise<Deployment[]> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) if (v) params[k] = v;
  const { data } = await api.get(`${projectPath(projectId)}/deployments`, { params });
  return unwrapList<Deployment>(data, "deployments");
}

export async function getDeployment(projectId: string, deploymentId: string): Promise<Deployment | null> {
  const { data } = await api.get(`${projectPath(projectId)}/deployments/${deploymentId}`);
  return unwrapOne<Deployment>(data, "deployment");
}

export async function createDeployment(
  projectId: string,
  input: { serviceId: string; environmentId: string; imageTag?: string },
) {
  const { data } = await api.post(`${projectPath(projectId)}/deployments`, input);
  return unwrapOne<Deployment>(data, "deployment");
}

export async function getDeploymentEvents(
  projectId: string,
  deploymentId: string,
  after?: string,
): Promise<DeploymentEvent[]> {
  const { data } = await api.get(`${projectPath(projectId)}/deployments/${deploymentId}/events`, {
    params: after ? { after } : undefined,
  });
  return unwrapList<DeploymentEvent>(data, "events");
}

export async function rollbackDeployment(projectId: string, deploymentId: string) {
  const { data } = await api.post(`${projectPath(projectId)}/deployments/${deploymentId}/rollback`);
  return unwrapOne<Deployment>(data, "deployment");
}

export async function stopDeployment(projectId: string, deploymentId: string) {
  const { data } = await api.post(`${projectPath(projectId)}/deployments/${deploymentId}/stop`);
  return unwrapOne<Deployment>(data, "deployment");
}

// ---- Webhook (push to deploy) ----
// v2: `{ webhook: { autoDeploy, hasWebhook, githubWebhookId, payloadUrl } }`; legacy bodies were flat
// or nested under `data`/`result` and used `enabled`/`webhookId`/`url`.
function toWebhookStatus(o: Record<string, unknown>): WebhookStatus {
  const id = o.githubWebhookId ?? o.webhookId ?? null;
  return {
    autoDeploy: Boolean(o.autoDeploy ?? o.enabled),
    hasWebhook: Boolean(o.hasWebhook ?? id),
    githubWebhookId: id != null ? String(id) : null,
    payloadUrl: typeof o.payloadUrl === "string" ? o.payloadUrl : typeof o.url === "string" ? o.url : null,
  };
}

const webhookPath = (projectId: string) => `${projectPath(projectId)}/webhook`;
const unwrapWebhook = (data: unknown) => unwrapMerged(data, "webhook", "data", "result");

export async function getWebhookStatus(projectId: string): Promise<WebhookStatus> {
  const { data } = await api.get(webhookPath(projectId));
  return toWebhookStatus(unwrapWebhook(data));
}

export async function enableWebhook(projectId: string): Promise<WebhookEnableResult> {
  const { data } = await api.post(webhookPath(projectId));
  const o = unwrapWebhook(data);
  const status = toWebhookStatus(o);
  return {
    ...status,
    autoDeploy: o.autoDeploy === undefined && o.enabled === undefined ? true : status.autoDeploy,
    manual: Boolean(o.manual),
    secret: typeof o.secret === "string" ? o.secret : null,
    instructions: typeof o.instructions === "string" ? o.instructions : null,
  };
}

export async function disableWebhook(projectId: string): Promise<WebhookStatus> {
  const { data } = await api.delete(webhookPath(projectId));
  return toWebhookStatus(unwrapWebhook(data));
}

// ---- GitHub ----
export async function getGithubStatus(): Promise<GithubStatus> {
  const { data } = await api.get("/api/github/status");
  const d = (data ?? {}) as Partial<GithubStatus>;
  return { connected: Boolean(d.connected), githubUsername: d.githubUsername ?? null };
}

export async function disconnectGithub() {
  await api.delete("/api/github/disconnect");
}

export async function listGithubRepos(): Promise<GithubRepo[]> {
  const { data } = await api.get("/api/github/repos");
  return unwrapList<Record<string, unknown>>(data, "repos", "repositories").map((r) => {
    const fullName = String(r.fullName ?? r.full_name ?? "");
    const ownerRaw = r.owner;
    const owner =
      typeof ownerRaw === "string"
        ? ownerRaw
        : ownerRaw && typeof ownerRaw === "object" && "login" in ownerRaw
          ? String((ownerRaw as { login: unknown }).login)
          : fullName.split("/")[0] ?? "";
    return {
      name: String(r.name ?? fullName.split("/")[1] ?? ""),
      fullName: fullName || `${owner}/${String(r.name ?? "")}`,
      owner,
      defaultBranch: String(r.defaultBranch ?? r.default_branch ?? "main"),
      private: Boolean(r.private),
    };
  });
}

export async function listGithubBranches(owner: string, repo: string): Promise<GithubBranch[]> {
  const { data } = await api.get(
    `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`,
  );
  return unwrapList<GithubBranch>(data, "branches");
}

// ---- Audit ----
export interface AuditPage {
  logs: AuditLog[];
  nextCursor: string | null;
}

export async function listAuditLogs(projectId?: string, cursor?: string): Promise<AuditPage> {
  const url = projectId ? `${projectPath(projectId)}/audit-logs` : "/api/audit-logs";
  const { data } = await api.get(url, { params: { limit: 50, ...(cursor ? { cursor } : {}) } });
  return { logs: unwrapList<AuditLog>(data, "auditLogs", "logs", "auditlogs"), nextCursor: unwrapCursor(data) };
}

// ---- Auth sessions ----
export async function listSessions(): Promise<Session[]> {
  const { data } = await api.get("/auth/sessions");
  return unwrapList<Session>(data, "sessions");
}

/** Revokes one of the current user's sessions. Returns true if it was the current one (caller is now signed out). */
export async function revokeSession(sessionId: string): Promise<boolean> {
  const { data } = await api.delete(`/auth/sessions/${encodeURIComponent(sessionId)}`);
  return Boolean(data && typeof data === "object" && "current" in data && data.current);
}

/** Revokes every session of the current user, including this one. */
export async function logoutAll(): Promise<void> {
  await api.post("/auth/logout-all");
}
