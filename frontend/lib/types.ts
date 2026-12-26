export interface User {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  githubUsername: string | null;
}

export interface Project {
  id: string;
  name: string;
  description?: string | null;
  githubOwner: string;
  githubRepository: string;
  githubBranch: string;
  createdAt: string;
  updatedAt: string;
  services?: Service[];
  environments?: Environment[];
  _count?: { services?: number; environments?: number; deployments?: number };
}

export interface Environment {
  id: string;
  name: string;
  projectId: string;
  autoDeploy?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type DeploymentStrategy = "ROLLING" | "RECREATE" | "BLUE_GREEN" | (string & {});

export type ServiceSourceType = "IMAGE" | "REPO";

export interface Service {
  id: string;
  name: string;
  sourceType?: ServiceSourceType | (string & {});
  imageName?: string | null;
  dockerfilePath?: string | null;
  buildContext?: string | null;
  buildArgs?: Record<string, string> | null;
  healthCheckPath?: string | null;
  domain?: string | null;
  containerPort?: number | null;
  replicas: number;
  deploymentStrategy: DeploymentStrategy;
  healthCheckEnabled: boolean;
  projectId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceDependency {
  id: string;
  serviceId?: string;
  dependsOnServiceId: string;
  dependsOnService: Pick<Service, "id" | "name" | "imageName" | "containerPort">;
}

export interface EnvVariable {
  id: string;
  key: string;
  createdAt: string;
  updatedAt: string;
}

export const DEPLOYMENT_STATUSES = [
  "QUEUED",
  "BUILDING",
  "DEPLOYING",
  "HEALTH_CHECK",
  "RUNNING",
  "FAILED",
  "STOPPED",
  "ROLLED_BACK",
] as const;

export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const IN_PROGRESS_STATUSES: readonly string[] = ["QUEUED", "BUILDING", "DEPLOYING", "HEALTH_CHECK"];

export interface DeploymentEvent {
  id: string;
  deploymentId?: string;
  type: string;
  message?: string | null;
  metadata?: unknown;
  createdAt: string;
}

export type DeploymentTrigger = "MANUAL" | "WEBHOOK" | "ROLLBACK";

export interface Deployment {
  id: string;
  status: DeploymentStatus | (string & {});
  imageTag?: string | null;
  trigger?: DeploymentTrigger | (string & {}) | null;
  commitSha?: string | null;
  commitMessage?: string | null;
  projectId: string;
  serviceId: string;
  environmentId: string;
  rolledBackFromId?: string | null;
  createdAt: string;
  updatedAt: string;
  service?: { id?: string; name: string } | null;
  environment?: { id?: string; name: string } | null;
  events?: DeploymentEvent[];
}

export interface AuditLog {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown> | null;
  userId: string;
  projectId?: string | null;
  createdAt: string;
}

export interface WebhookStatus {
  autoDeploy: boolean;
  hasWebhook: boolean;
  githubWebhookId: string | null;
  payloadUrl: string | null;
}

export interface WebhookEnableResult extends WebhookStatus {
  manual: boolean;
  secret: string | null;
  /** Human-readable setup instructions (present when `manual` is true). */
  instructions: string | null;
}

export interface GithubStatus {
  connected: boolean;
  githubUsername: string | null;
}

export interface GithubRepo {
  name: string;
  fullName: string;
  owner: string;
  defaultBranch: string;
  private: boolean;
}

export interface GithubBranch {
  name: string;
}

export interface Session {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}

export type ProjectTab = "overview" | "services" | "environments" | "deployments" | "activity" | "settings";
