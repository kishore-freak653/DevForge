import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Deployment, Prisma, Service } from "@prisma/client";
import { errorField, errorMessage, errorMessageOr } from "../lib/errorInfo.js";
import { prisma } from "../lib/prisma.js";
import { decrypt, isEncrypted } from "../lib/crypto.js";
import { formatEnvFile, withTempSecretFile } from "../lib/secretFiles.js";
import * as deploymentEvents from "./deploymentEvents.js";
import { buildImage, normalizeBuildArgs, slugify } from "./builder.js";
import type { RoutingContext } from "./routing.js";

export type DeployDriver = "simulate" | "docker";

type StreamName = "stdout" | "stderr";

interface RunOptions {
  onLine?: (line: string, stream: StreamName) => unknown;
  timeoutMs?: number;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface RoutingModule {
  getRoutingDockerArgs: (params: RoutingContext) => unknown;
  getServiceUrl: (params: RoutingContext) => string | null | Promise<string | null>;
}

const CANCEL_REASONS = Object.freeze({ STOP: "stop", SHUTDOWN: "shutdown", TIMEOUT: "timeout" });
type CancelReason = (typeof CANCEL_REASONS)[keyof typeof CANCEL_REASONS];

/** Per-process state of one executing deployment. */
interface RunContext {
  cancelled: boolean;
  cancelReason: CancelReason | null;
  stopping: boolean;
  /** Names of containers this run started (removed again if it fails or is cancelled). */
  containers: string[];
  abort: AbortController;
  done: Promise<void> | null;
}

const deploymentRunInclude = {
  service: true,
  project: true,
  environment: { include: { environmentVariables: true } },
} satisfies Prisma.DeploymentInclude;

type RunDeploymentRow = Prisma.DeploymentGetPayload<{ include: typeof deploymentRunInclude }>;

/** Service fields stored in configSnapshot.service (see deploymentService). */
type ServiceSnapshot = Pick<
  Service,
  | "name"
  | "imageName"
  | "containerPort"
  | "replicas"
  | "deploymentStrategy"
  | "healthCheckEnabled"
  | "healthCheckPath"
  | "sourceType"
  | "dockerfilePath"
  | "buildContext"
  | "buildArgs"
>;

interface DeployConfig {
  serviceName: string;
  imageName: string | null;
  containerPort: number | null;
  replicas: number;
  deploymentStrategy: string;
  healthCheckEnabled: boolean;
  healthCheckPath: string;
  sourceType: "REPO" | "IMAGE";
  dockerfilePath: string;
  buildContext: string;
  buildArgs: Record<string, string>;
}

/** A started container (also stored in event metadata, hence a JSON-compatible type alias). */
type ContainerInfo = {
  name: string;
  containerId: string;
  hostPort: number | null;
  containerPort?: number | null;
};

interface ProbeResult {
  ok: boolean;
  status?: number;
  error?: unknown;
}

// Namespace import: publishControl/onControl come from the cross-process events module and may be absent.
const { EVENT_TYPES, recordEvent, setStatus } = deploymentEvents;
const ACTIVE_STATUSES = deploymentEvents.ACTIVE_STATUSES ?? ["QUEUED", "BUILDING", "DEPLOYING", "HEALTH_CHECK"];

/** Cross-process control message asking the worker that owns a run to stop it. */
export const STOP_CONTROL_TYPE = "deployment.stop";

// Optional reverse-proxy integration (src/services/routing.js). Falls back to no-op if absent.
let routingPromise: Promise<RoutingModule> | null = null;
function loadRouting(): Promise<RoutingModule> {
  if (!routingPromise) {
    routingPromise = import("./routing.js")
      .then((mod): RoutingModule => ({
        getRoutingDockerArgs: typeof mod.getRoutingDockerArgs === "function" ? mod.getRoutingDockerArgs : () => [],
        getServiceUrl: typeof mod.getServiceUrl === "function" ? mod.getServiceUrl : () => null,
      }))
      .catch(() => ({ getRoutingDockerArgs: () => [], getServiceUrl: () => null }));
  }
  return routingPromise;
}

async function getRoutingArgs(params: RoutingContext): Promise<string[]> {
  try {
    const { getRoutingDockerArgs } = await loadRouting();
    const args = await getRoutingDockerArgs(params);
    return Array.isArray(args) ? args.map(String) : [];
  } catch (error) {
    console.error("Routing args failed:", error);
    return [];
  }
}

async function getUrl(params: RoutingContext): Promise<string | null> {
  try {
    const { getServiceUrl } = await loadRouting();
    return (await getServiceUrl(params)) ?? null;
  } catch (error) {
    console.error("Routing URL failed:", error);
    return null;
  }
}

const MAX_LOG_LINE = 500;
const HEALTH_TIMEOUT_MS = Number(process.env.DEPLOY_HEALTH_TIMEOUT_MS) || 30_000;
const HEALTH_INTERVAL_MS = 1_000;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// deploymentId -> { cancelled, cancelReason, stopping, containers: string[], abort: AbortController, done: Promise }
// Local to this process: with a standalone worker the API process holds no runs.
const activeRuns = new Map<string, RunContext>();

const STOP_WAIT_MS = Number(process.env.DEPLOY_STOP_WAIT_MS) || 5_000;

class CancelledError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const truncateLine = (line: string): string =>
  line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}... [truncated]` : line;

const sanitizeName = (value: unknown): string =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 40) || "x";

/** True while THIS process is executing the deployment. */
export const isRunActive = (deploymentId: string): boolean => activeRuns.has(deploymentId);

/** Ids of deployments executing in this process. */
export const getActiveRunIds = (): string[] => [...activeRuns.keys()];

/**
 * Runs a command without a shell. Streams complete output lines to onLine.
 */
function run(command: string, args: string[], { onLine, timeoutMs = 10 * 60_000 }: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, { shell: false, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: String(errorMessage(error)) });
      return;
    }

    let stdout = "";
    let stderr = "";
    const buffers: Record<StreamName, string> = { stdout: "", stderr: "" };

    const handle = (streamName: StreamName) => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (streamName === "stdout") stdout += text;
      else stderr += text;
      if (!onLine) return;
      buffers[streamName] += text;
      const lines = buffers[streamName].split(/\r?\n/);
      buffers[streamName] = lines.pop() ?? ""; // split() always returns at least one element
      for (const line of lines) {
        if (line.trim()) onLine(truncateLine(line), streamName);
      }
    };

    child.stdout.on("data", handle("stdout"));
    child.stderr.on("data", handle("stderr"));

    const timer = setTimeout(() => child.kill(), timeoutMs);

    child.on("error", (error: Error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || String(error?.message ?? error) });
    });

    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      if (onLine) {
        const names: StreamName[] = ["stdout", "stderr"];
        for (const name of names) {
          if (buffers[name].trim()) onLine(truncateLine(buffers[name]), name);
        }
      }
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

let driverPromise: Promise<DeployDriver> | null = null;

/** Resolves to "simulate" or "docker". Cached for the life of the process. */
export function getDriver(): Promise<DeployDriver> {
  if (!driverPromise) {
    driverPromise = (async (): Promise<DeployDriver> => {
      const configured = (process.env.DEPLOY_DRIVER ?? "").trim().toLowerCase();
      if (configured === "simulate") return "simulate";
      const probe = await run("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
      if (probe.code === 0) return "docker";
      if (configured === "docker") {
        console.warn("DEPLOY_DRIVER=docker but the Docker daemon is unreachable; deployments will fail.");
        return "docker";
      }
      console.warn("Docker is unavailable; using simulated deployment driver.");
      return "simulate";
    })();
  }
  return driverPromise;
}

const log = (deploymentId: string, message: string, metadata?: Prisma.InputJsonValue) =>
  recordEvent(deploymentId, EVENT_TYPES.LOG, message, metadata);

const logError = (deploymentId: string, message: string, metadata?: Prisma.InputJsonValue) =>
  recordEvent(deploymentId, EVENT_TYPES.ERROR, message, metadata);

function checkCancelled(ctx: RunContext): void {
  if (ctx.cancelled) throw new CancelledError("Deployment was stopped");
}

async function loadDeployment(deploymentId: string): Promise<RunDeploymentRow | null> {
  return prisma.deployment.findUnique({
    where: { id: deploymentId },
    include: deploymentRunInclude,
  });
}

const normalizeHealthPath = (value: unknown): string => {
  const p = typeof value === "string" ? value.trim() : "";
  return p.startsWith("/") && !p.startsWith("//") ? p : "/";
};

/** Effective config: prefer the snapshot (so rollbacks reuse the old config), fall back to live service. */
function resolveConfig(deployment: RunDeploymentRow): DeployConfig {
  // configSnapshot is JSON written by deploymentService; its service entry mirrors the Service columns.
  const snap = (deployment.configSnapshot as { service?: Partial<ServiceSnapshot> } | null)?.service ?? {};
  const svc = deployment.service;
  const pick = <K extends keyof ServiceSnapshot>(key: K): ServiceSnapshot[K] => {
    const value = snap[key];
    return value !== undefined ? (value as ServiceSnapshot[K]) : svc[key]; // TS does not narrow generic lookups
  };
  return {
    serviceName: pick("name"),
    imageName: pick("imageName"),
    containerPort: pick("containerPort"),
    replicas: Math.max(1, Number(pick("replicas")) || 1),
    deploymentStrategy: pick("deploymentStrategy") || "ROLLING",
    healthCheckEnabled: pick("healthCheckEnabled") !== false,
    healthCheckPath: normalizeHealthPath(pick("healthCheckPath")),
    sourceType: pick("sourceType") === "REPO" ? "REPO" : "IMAGE",
    dockerfilePath: pick("dockerfilePath") || "Dockerfile",
    buildContext: pick("buildContext") || ".",
    buildArgs: normalizeBuildArgs(pick("buildArgs")),
  };
}

/** REPO services build an image unless the deployment already carries one (e.g. rollbacks). */
const needsBuild = (deployment: Pick<Deployment, "imageTag">, config: DeployConfig): boolean =>
  config.sourceType === "REPO" && !deployment.imageTag;

async function saveImageTag(deploymentId: string, imageTag: string): Promise<void> {
  await prisma.deployment.update({ where: { id: deploymentId }, data: { imageTag } });
}

async function findPreviousRunning(deployment: Pick<Deployment, "id" | "serviceId" | "environmentId">): Promise<{ id: string }[]> {
  return prisma.deployment.findMany({
    where: {
      serviceId: deployment.serviceId,
      environmentId: deployment.environmentId,
      status: "RUNNING",
      id: { not: deployment.id },
    },
    select: { id: true },
  });
}

/** Marks superseded deployments: ROLLED_BACK when the new one is a rollback, otherwise STOPPED. */
async function retirePrevious(
  deployment: Pick<Deployment, "id" | "rolledBackFromId">,
  previous: { id: string }[],
  removeContainers: boolean,
): Promise<void> {
  const nextStatus = deployment.rolledBackFromId ? "ROLLED_BACK" : "STOPPED";
  for (const prev of previous) {
    if (removeContainers) await removeContainersForDeployment(prev.id);
    await setStatus(prev.id, nextStatus, `Superseded by deployment ${deployment.id}`, {
      supersededBy: deployment.id,
    });
  }
}

// ---------------------------------------------------------------------------
// Docker helpers
// ---------------------------------------------------------------------------

async function listContainersForDeployment(deploymentId: string): Promise<string[]> {
  const result = await run("docker", ["ps", "-aq", "--filter", `label=devforge.deployment=${deploymentId}`], {
    timeoutMs: 30_000,
  });
  if (result.code !== 0) throw new Error(`docker ps failed: ${truncateLine(result.stderr.trim())}`);
  return result.stdout.split(/\s+/).filter(Boolean);
}

async function removeContainers(ids: string[]): Promise<{ code: number; stderr?: string }> {
  if (ids.length === 0) return { code: 0 };
  return run("docker", ["rm", "-f", ...ids], { timeoutMs: 60_000 });
}

export async function removeContainersForDeployment(deploymentId: string): Promise<number> {
  const ids = await listContainersForDeployment(deploymentId);
  const result = await removeContainers(ids);
  if (result.code !== 0) {
    await logError(deploymentId, `Failed to remove containers: ${truncateLine(result.stderr || "")}`);
    throw new Error(`Failed to remove containers for deployment ${deploymentId}`);
  }
  return ids.length;
}

export function getContainerResourceArgs({
  memory = process.env.DEPLOY_CONTAINER_MEMORY,
  cpus = process.env.DEPLOY_CONTAINER_CPUS,
  pidsLimit = process.env.DEPLOY_CONTAINER_PIDS_LIMIT,
}: {
  memory?: string;
  cpus?: string;
  pidsLimit?: string;
} = {}): string[] {
  const args: string[] = [];
  if (memory) {
    if (!/^[1-9]\d*(?:b|k|m|g)?$/i.test(memory)) throw new Error("Invalid DEPLOY_CONTAINER_MEMORY");
    args.push("--memory", memory);
  }
  if (cpus) {
    const value = Number(cpus);
    if (!Number.isFinite(value) || value <= 0 || value > 256) throw new Error("Invalid DEPLOY_CONTAINER_CPUS");
    args.push("--cpus", cpus);
  }
  if (pidsLimit) {
    const value = Number(pidsLimit);
    if (!Number.isInteger(value) || value < 1 || value > 32768) {
      throw new Error("Invalid DEPLOY_CONTAINER_PIDS_LIMIT");
    }
    args.push("--pids-limit", pidsLimit);
  }
  return args;
}

export function getPublishedPortArgs(
  containerPort: number | null,
  proxyEnabled = process.env.PROXY_ENABLED === "true",
): string[] {
  return containerPort && !proxyEnabled ? ["-p", String(containerPort)] : [];
}

/**
 * Decrypts the environment's variables and renders them as docker --env-file contents.
 * Returns { envFile, keys }. envFile holds decrypted values: never log it, and hand it to docker
 * only through withTempSecretFile (never argv). Throws (naming the key only) on decrypt failure or
 * values docker's env-file format cannot represent (line breaks / NUL).
 */
async function buildEnvFile(
  deployment: RunDeploymentRow,
  ctxLog: (message: string) => unknown,
): Promise<{ envFile: string; keys: string[] }> {
  const vars: { key: string; value: string }[] = [];
  for (const variable of deployment.environment.environmentVariables) {
    if (!ENV_KEY_PATTERN.test(variable.key)) {
      await ctxLog(`Skipping environment variable with invalid name "${variable.key}"`);
      continue;
    }
    let value: string;
    try {
      // Legacy rows may still hold plaintext.
      value = isEncrypted(variable.encryptedValue) ? decrypt(variable.encryptedValue) : variable.encryptedValue;
    } catch {
      throw new Error(`Unable to decrypt environment variable "${variable.key}"`);
    }
    vars.push({ key: variable.key, value });
  }
  const envFile = formatEnvFile(vars); // throws with the key name only
  return { envFile, keys: vars.map((v) => v.key) };
}

async function readHostPort(containerName: string, containerPort: number): Promise<number | null> {
  const result = await run("docker", ["port", containerName, `${containerPort}/tcp`], { timeoutMs: 30_000 });
  if (result.code !== 0) return null;
  // e.g. "0.0.0.0:49153\n[::]:49153"
  const match = result.stdout.match(/:(\d+)\s*$/m);
  return match ? Number(match[1]) : null;
}

async function isContainerRunning(containerName: string): Promise<boolean> {
  const result = await run("docker", ["inspect", "-f", "{{.State.Running}}", containerName], { timeoutMs: 15_000 });
  return result.code === 0 && result.stdout.trim() === "true";
}

/**
 * "network": probe http://<containerName>:<containerPort> over the shared proxy network
 * (backend runs inside compose). "host": probe http://localhost:<hostPort>.
 * HEALTH_CHECK_MODE=host|network forces; otherwise network when PROXY_ENABLED=true.
 */
export function getHealthCheckMode(): "host" | "network" {
  const forced = (process.env.HEALTH_CHECK_MODE ?? "").trim().toLowerCase();
  if (forced === "host" || forced === "network") return forced;
  return process.env.PROXY_ENABLED === "true" ? "network" : "host";
}

function healthTarget(container: ContainerInfo): string | null {
  if (getHealthCheckMode() === "network") {
    return container.containerPort ? `http://${container.name}:${container.containerPort}` : null;
  }
  return container.hostPort ? `http://localhost:${container.hostPort}` : null;
}

async function probeHttp(baseUrl: string | null, healthPath = "/"): Promise<ProbeResult> {
  try {
    const response = await fetch(`${baseUrl}${healthPath}`, {
      signal: AbortSignal.timeout(3_000),
      redirect: "manual",
    });
    await response.body?.cancel().catch(() => {});
    return { ok: response.status < 500, status: response.status };
  } catch (error) {
    return { ok: false, error: errorField(errorField(error, "cause"), "code") ?? errorField(error, "name") ?? "error" };
  }
}

async function healthCheckContainer(
  deploymentId: string,
  container: ContainerInfo,
  ctx: RunContext,
  healthPath = "/",
): Promise<boolean> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let attempt = 0;
  while (Date.now() < deadline) {
    checkCancelled(ctx);
    attempt += 1;
    const result = await probeHttp(healthTarget(container), healthPath);
    if (result.ok) {
      await recordEvent(deploymentId, EVENT_TYPES.HEALTH_CHECK, `${container.name} healthy (HTTP ${result.status})`, {
        container: container.name,
        hostPort: container.hostPort,
        attempt,
        status: result.status,
        healthy: true,
      });
      return true;
    }
    if (attempt === 1 || attempt % 5 === 0) {
      await recordEvent(
        deploymentId,
        EVENT_TYPES.HEALTH_CHECK,
        `${container.name} not ready (attempt ${attempt}: ${result.status ? `HTTP ${result.status}` : result.error})`,
        { container: container.name, hostPort: container.hostPort, attempt, healthy: false },
      );
    }
    if (!(await isContainerRunning(container.name))) {
      await logError(deploymentId, `${container.name} exited during health check`);
      return false;
    }
    await sleep(HEALTH_INTERVAL_MS);
  }
  await recordEvent(deploymentId, EVENT_TYPES.HEALTH_CHECK, `${container.name} failed health check after ${HEALTH_TIMEOUT_MS / 1000}s`, {
    container: container.name,
    hostPort: container.hostPort,
    healthy: false,
  });
  return false;
}

async function dumpContainerLogs(deploymentId: string, containerName: string): Promise<void> {
  await run("docker", ["logs", "--tail", "50", containerName], {
    timeoutMs: 30_000,
    onLine: (line) => log(deploymentId, `[${containerName}] ${line}`),
  });
}

async function runDocker(deployment: RunDeploymentRow, ctx: RunContext): Promise<void> {
  const id = deployment.id;
  const config = resolveConfig(deployment);
  let image = deployment.imageTag || (config.sourceType === "REPO" ? null : config.imageName);

  if (needsBuild(deployment, config)) {
    await setStatus(id, "BUILDING", `Building from ${deployment.project.githubOwner}/${deployment.project.githubRepository}`);
    try {
      image = await buildImage({
        deployment,
        service: {
          ...deployment.service,
          name: config.serviceName,
          dockerfilePath: config.dockerfilePath,
          buildContext: config.buildContext,
          buildArgs: config.buildArgs,
        },
        project: deployment.project,
        userId: deployment.project.userId,
        commitSha: deployment.commitSha || null,
        emitLog: (line) => log(id, line),
        signal: ctx.abort.signal,
      });
    } catch (error) {
      if (errorField(error, "aborted")) throw new CancelledError("Deployment was stopped");
      throw error;
    }
    checkCancelled(ctx);
    await saveImageTag(id, image);
  } else {
    await setStatus(id, "BUILDING", "Preparing image");
    if (!image) {
      throw new Error("No image specified: set the service imageName or pass imageTag");
    }

    if (config.sourceType === "REPO") {
      // Previously built image (rollback): it only exists locally.
      const local = await run("docker", ["image", "inspect", image], { timeoutMs: 30_000 });
      if (local.code !== 0) throw new Error(`Built image ${image} is no longer available locally`);
      await log(id, `Using previously built image ${image}`);
    } else {
      await log(id, `Pulling image ${image}`);
      const pull = await run("docker", ["pull", image], { onLine: (line) => log(id, line) });
      checkCancelled(ctx);
      if (pull.code !== 0) {
        const local = await run("docker", ["image", "inspect", image], { timeoutMs: 30_000 });
        if (local.code !== 0) {
          throw new Error(`Unable to pull image ${image}`);
        }
        await log(id, `Pull failed; using locally available image ${image}`);
      }
    }
  }
  checkCancelled(ctx);

  const routingParams: RoutingContext = {
    project: deployment.project,
    service: deployment.service,
    environment: deployment.environment,
    deployment,
  };
  const routingArgs = await getRoutingArgs(routingParams);

  const previous = await findPreviousRunning(deployment);
  const rolling = String(config.deploymentStrategy).toUpperCase() === "ROLLING";

  if (!rolling && previous.length > 0) {
    await log(id, `Strategy ${config.deploymentStrategy}: stopping previous deployment before starting new containers`);
    await retirePrevious(deployment, previous, true);
  }

  await setStatus(id, "DEPLOYING", `Starting ${config.replicas} container(s)`);
  const { envFile, keys } = await buildEnvFile(deployment, (msg) => log(id, msg));
  if (keys.length > 0) await log(id, `Injecting ${keys.length} environment variable(s): ${keys.join(", ")}`);

  const baseName = `devforge-${sanitizeName(config.serviceName)}-${sanitizeName(deployment.environment.name)}-${id.slice(0, 8)}`;
  const containers: ContainerInfo[] = [];

  for (let i = 0; i < config.replicas; i += 1) {
    checkCancelled(ctx);
    const name = config.replicas > 1 ? `${baseName}-${i + 1}` : baseName;
    const args = [
      "run", "-d",
      "--name", name,
      "--restart", "unless-stopped",
      "--label", `devforge.deployment=${id}`,
      "--label", `devforge.service=${deployment.serviceId}`,
      "--label", `devforge.environment=${deployment.environmentId}`,
      ...getContainerResourceArgs(),
      ...routingArgs,
    ];
    args.push(...getPublishedPortArgs(config.containerPort));

    await log(id, `docker run ${name} (${image})`);
    // Decrypted values go through a 0600 temp file (docker reads it client-side when `docker run`
    // starts), never argv, so they don't show up in the host process list. The file is deleted as
    // soon as `docker run -d` returns.
    const result = keys.length > 0
      ? await withTempSecretFile(envFile, (envFilePath) =>
          run("docker", [...args, "--env-file", envFilePath, image], { timeoutMs: 120_000 }))
      : await run("docker", [...args, image], { timeoutMs: 120_000 });
    if (result.code !== 0) {
      throw new Error(`Failed to start container ${name}: ${truncateLine(result.stderr.trim())}`);
    }
    const containerId = result.stdout.trim().slice(0, 12);
    ctx.containers.push(name);

    const hostPort = config.containerPort ? await readHostPort(name, config.containerPort) : null;
    containers.push({ name, containerId, hostPort, containerPort: config.containerPort ?? null });
    await log(id, `Started ${name} (${containerId})${hostPort ? ` on host port ${hostPort}` : ""}`, {
      container: name,
      containerId,
      hostPort,
    });
  }

  if (config.healthCheckEnabled && config.containerPort) {
    await setStatus(id, "HEALTH_CHECK", `Running health checks (${getHealthCheckMode()} mode, path ${config.healthCheckPath})`);
    for (const container of containers) {
      if (!healthTarget(container)) {
        throw new Error(`Could not determine host port for ${container.name}`);
      }
      const healthy = await healthCheckContainer(id, container, ctx, config.healthCheckPath);
      if (!healthy) {
        await dumpContainerLogs(id, container.name);
        throw new Error(`Health check failed for ${container.name}`);
      }
    }
  } else {
    await log(id, "Health check skipped (disabled or no container port)");
  }

  checkCancelled(ctx);

  if (rolling && previous.length > 0) {
    await log(id, `Rolling update: retiring ${previous.length} previous deployment(s)`);
    await retirePrevious(deployment, previous, true);
  }

  const url = await getUrl(routingParams);
  await setStatus(id, "RUNNING", url ? `Deployment is running at ${url}` : "Deployment is running", {
    containers,
    image,
    url,
  });
}

// ---------------------------------------------------------------------------
// Simulated driver
// ---------------------------------------------------------------------------

const SIM_DELAY_MS = Number(process.env.DEPLOY_SIMULATE_DELAY_MS) || 800;

async function runSimulated(deployment: RunDeploymentRow, ctx: RunContext): Promise<void> {
  const id = deployment.id;
  const config = resolveConfig(deployment);
  const step = async () => {
    await sleep(SIM_DELAY_MS);
    checkCancelled(ctx);
  };

  await log(id, "Simulated driver active (DEPLOY_DRIVER=simulate or Docker unavailable)");
  let image: string;
  if (needsBuild(deployment, config)) {
    const project = deployment.project;
    image = `devforge/${slugify(project.name)}-${slugify(config.serviceName)}:sim-${id.replace(/-/g, "").slice(0, 8)}`;
    await setStatus(id, "BUILDING", `Building from ${project.githubOwner}/${project.githubRepository} (simulated)`);
    await log(id, `Cloning ${project.githubOwner}/${project.githubRepository} (branch ${project.githubBranch})`);
    await step();
    if (deployment.commitSha) await log(id, `Checked out ${deployment.commitSha.slice(0, 12)}`);
    await log(id, `Building image ${image} (-f ${config.dockerfilePath}, context ${config.buildContext})`);
    await step();
    await log(id, "#1 [internal] load build definition from Dockerfile");
    await log(id, "#2 [internal] load metadata");
    await step();
    await log(id, "#3 [build 1/3] COPY . .");
    await log(id, "#4 exporting to image");
    await step();
    await log(id, `Built image ${image}`);
    await saveImageTag(id, image);
  } else {
    image = deployment.imageTag || config.imageName || `${sanitizeName(config.serviceName)}:latest`;
    await setStatus(id, "BUILDING", "Preparing image (simulated)");
    await step();
    await log(id, `Pulling image ${image}`);
    await step();
    await log(id, `${image}: pull complete`);
  }

  const previous = await findPreviousRunning(deployment);
  await setStatus(id, "DEPLOYING", `Starting ${config.replicas} container(s) (simulated)`);
  // Same validation as the docker driver (decrypt + env-file format); contents are discarded.
  const { keys } = await buildEnvFile(deployment, (msg) => log(id, msg));
  if (keys.length > 0) await log(id, `Injecting ${keys.length} environment variable(s): ${keys.join(", ")}`);

  const containers: ContainerInfo[] = [];
  for (let i = 0; i < config.replicas; i += 1) {
    await step();
    const name = `devforge-${sanitizeName(config.serviceName)}-${sanitizeName(deployment.environment.name)}-${id.slice(0, 8)}${config.replicas > 1 ? `-${i + 1}` : ""}`;
    const hostPort = config.containerPort ? 40000 + Math.floor(Math.random() * 20000) : null;
    containers.push({ name, containerId: "simulated", hostPort });
    await log(id, `Started ${name}${hostPort ? ` on host port ${hostPort}` : ""}`, { container: name, hostPort });
  }

  if (config.healthCheckEnabled && config.containerPort) {
    await setStatus(id, "HEALTH_CHECK", "Running health checks (simulated)");
    for (const container of containers) {
      await step();
      await recordEvent(id, EVENT_TYPES.HEALTH_CHECK, `${container.name} healthy (simulated)`, {
        container: container.name,
        healthy: true,
      });
    }
  }

  await step();
  if (previous.length > 0) {
    await log(id, `Retiring ${previous.length} previous deployment(s)`);
    await retirePrevious(deployment, previous, false);
  }
  const url = await getUrl({
    project: deployment.project,
    service: deployment.service,
    environment: deployment.environment,
    deployment,
  });
  await setStatus(id, "RUNNING", "Deployment is running (simulated)", { containers, image, url, simulated: true });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function cancelRun(ctx: RunContext, reason: CancelReason): void {
  if (ctx.cancelled) return;
  ctx.cancelled = true;
  ctx.cancelReason = reason;
  ctx.abort.abort();
}

/**
 * Executes a QUEUED deployment and resolves when it has finished (any final status).
 * Never throws; failures end in FAILED status. `signal` (e.g. the pg-boss job signal, aborted on
 * job expiry) cancels the run and marks it FAILED "Deployment timed out".
 */
export async function startDeployment(deploymentId: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
  const existing = activeRuns.get(deploymentId);
  // done is assigned synchronously right after the run is registered, so it is set here.
  if (existing) return existing.done ?? undefined;
  const ctx: RunContext = {
    cancelled: false,
    cancelReason: null,
    stopping: false,
    containers: [],
    abort: new AbortController(),
    done: null,
  };
  activeRuns.set(deploymentId, ctx);
  ctx.done = executeRun(deploymentId, ctx, signal);
  return ctx.done;
}

/** Awaitable alias used by the worker (startDeployment already resolves on completion). */
export const runDeployment = (deploymentId: string, options?: { signal?: AbortSignal }): Promise<void> =>
  startDeployment(deploymentId, options);

async function executeRun(deploymentId: string, ctx: RunContext, signal?: AbortSignal): Promise<void> {
  // Yield once so startDeployment assigns ctx.done before any work (and any stop) happens.
  await Promise.resolve();
  let driver: DeployDriver = "simulate";
  const onExternalAbort = () => cancelRun(ctx, CANCEL_REASONS.TIMEOUT);
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const deployment = await loadDeployment(deploymentId);
    if (!deployment) return;
    if (deployment.status !== "QUEUED") {
      // Stopped (or otherwise finalised) while waiting in the queue.
      console.warn(`Deployment ${deploymentId} is ${deployment.status}, not QUEUED; skipping`);
      return;
    }
    checkCancelled(ctx);
    driver = await getDriver();
    if (driver === "docker") await runDocker(deployment, ctx);
    else await runSimulated(deployment, ctx);
  } catch (error) {
    if (error instanceof CancelledError || ctx.cancelled) {
      if (driver === "docker" && ctx.containers.length > 0) await removeContainers(ctx.containers);
      if (ctx.cancelReason === CANCEL_REASONS.STOP) return; // stopLocalRun owns the final status.
      const message = ctx.cancelReason === CANCEL_REASONS.SHUTDOWN ? "Worker shut down" : "Deployment timed out";
      await logError(deploymentId, message);
      try {
        await setStatus(deploymentId, "FAILED", message);
      } catch (statusError) {
        console.error("Unable to mark deployment failed:", statusError);
      }
      return;
    }
    console.error(`Deployment ${deploymentId} failed:`, error);
    await logError(deploymentId, errorMessageOr(error, "Deployment failed"));
    if (driver === "docker" && ctx.containers.length > 0) {
      await log(deploymentId, `Removing ${ctx.containers.length} new container(s); previous deployment left running`);
      await removeContainers(ctx.containers);
    }
    try {
      await setStatus(deploymentId, "FAILED", errorMessageOr(error, "Deployment failed"));
    } catch (statusError) {
      console.error("Unable to mark deployment failed:", statusError);
    }
  } finally {
    signal?.removeEventListener?.("abort", onExternalAbort);
    activeRuns.delete(deploymentId);
  }
}

/**
 * Aborts every run in this process (worker shutdown). Each ends FAILED "Worker shut down".
 * Resolves when all aborted runs have settled.
 */
export async function abortAllRuns(): Promise<void> {
  const runs = [...activeRuns.values()];
  for (const ctx of runs) cancelRun(ctx, CANCEL_REASONS.SHUTDOWN);
  await Promise.allSettled(runs.map((ctx) => ctx.done));
}

/** Resolves true when all local runs finished within timeoutMs, false otherwise. */
export async function waitForActiveRuns(timeoutMs: number): Promise<boolean> {
  const pending = [...activeRuns.values()].map((ctx) => ctx.done);
  if (pending.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.allSettled(pending).then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function finalizeStopped(deploymentId: string, message = "Deployment stopped"): Promise<void> {
  const driver = await getDriver();
  if (driver === "docker") {
    const removed = await removeContainersForDeployment(deploymentId);
    await log(deploymentId, `Removed ${removed} container(s)`);
  } else {
    await log(deploymentId, "Stopped simulated containers");
  }
  await setStatus(deploymentId, "STOPPED", message);
}

async function stopLocalRun(deploymentId: string, ctx: RunContext): Promise<void> {
  if (ctx.stopping) return ctx.done ?? undefined;
  ctx.stopping = true;
  cancelRun(ctx, CANCEL_REASONS.STOP);
  // The run removes the containers it started and unwinds; then finalise.
  await ctx.done?.catch(() => {});
  await finalizeStopped(deploymentId);
}

async function publishStop(deploymentId: string): Promise<boolean> {
  if (typeof deploymentEvents.publishControl !== "function") return false;
  try {
    await deploymentEvents.publishControl({ type: STOP_CONTROL_TYPE, deploymentId });
    return true;
  } catch (error) {
    console.error("Unable to publish stop control message:", error);
    return false;
  }
}

async function readStatus(deploymentId: string): Promise<string | null> {
  const row = await prisma.deployment.findUnique({ where: { id: deploymentId }, select: { status: true } });
  return row?.status ?? null;
}

/**
 * Stops a deployment from any process.
 * - Run is local: abort it, remove its containers, set STOPPED.
 * - RUNNING or active in another process: ask a worker to stop it and wait for confirmation.
 * - QUEUED: set STOPPED now (the worker skips jobs whose deployment is no longer QUEUED) and
 *   broadcast stop in case a worker picked it up at the same moment.
 */
export async function stopDeployment(deploymentId: string): Promise<void> {
  const ctx = activeRuns.get(deploymentId);
  if (ctx) return stopLocalRun(deploymentId, ctx);

  const status = await readStatus(deploymentId);
  if (!status) return;

  if (status === "QUEUED") {
    await setStatus(deploymentId, "STOPPED", "Deployment stopped before it started");
    await publishStop(deploymentId);
    return;
  }

  if (status !== "RUNNING" && !ACTIVE_STATUSES.includes(status)) return;
  if (!(await publishStop(deploymentId))) {
    throw new Error("Unable to send deployment stop request to the worker");
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(250);
    const current = await readStatus(deploymentId);
    if (!current || current === "STOPPED" || (!ACTIVE_STATUSES.includes(current) && current !== "RUNNING")) return;
  }
  throw new Error(`Worker did not confirm stop for deployment ${deploymentId}`);
}

/** Handles cross-process stop requests; only workers own Docker cleanup. */
export async function handleControlMessage(message: deploymentEvents.ControlMessage | null | undefined): Promise<void> {
  const deploymentId = message?.deploymentId;
  if (!message || message.type !== STOP_CONTROL_TYPE || typeof deploymentId !== "string") return;
  const ctx = activeRuns.get(deploymentId);
  try {
    if (ctx) {
      await stopLocalRun(deploymentId, ctx);
      return;
    }

    await prisma.$transaction(
      async (tx) => {
        const locks = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${`devforge:stop:${deploymentId}`})) AS locked
        `;
        if (!locks[0]?.locked) return;
        const deployment = await tx.deployment.findUnique({
          where: { id: deploymentId },
          select: { status: true },
        });
        if (deployment?.status === "RUNNING") await finalizeStopped(deploymentId);
      },
      { maxWait: 10_000, timeout: 90_000 },
    );
  } catch (error) {
    console.error(`Unable to stop deployment ${deploymentId}:`, error);
    throw error;
  }
}
