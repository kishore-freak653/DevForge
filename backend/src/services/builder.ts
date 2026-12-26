import { spawn } from "node:child_process";
import { access, mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { errorField } from "../lib/errorInfo.js";
import { withTempSecretFile } from "../lib/secretFiles.js";

/** Project fields the builder reads (a Project row satisfies this). */
export interface BuildProject {
  name?: string | null;
  githubOwner?: string | null;
  githubRepository?: string | null;
  githubBranch?: string | null;
}

/** Service fields the builder reads (a Service row, possibly with snapshot overrides). */
export interface BuildService {
  name?: string | null;
  dockerfilePath?: string | null;
  buildContext?: string | null;
  buildArgs?: unknown;
}

export interface BuildImageOptions {
  deployment: { id: string };
  service?: BuildService | null;
  project?: BuildProject | null;
  userId: string;
  commitSha?: string | null;
  emitLog?: (line: string) => unknown;
  signal?: AbortSignal;
}

export interface AskpassScript {
  fileName: string;
  contents: string;
  mode: number;
}

type Redactor = (text: unknown) => string;
type StreamName = "stdout" | "stderr";

interface RunCommandOptions {
  cwd: string;
  onLine?: (line: string) => void;
  redact: Redactor;
  signal?: AbortSignal;
  timeoutMs: number;
  env?: Record<string, string>;
}

interface CommandResult {
  code: number;
  stderrTail: string;
  aborted: boolean;
}

const MAX_LOG_LINE = 500;
const CLONE_TIMEOUT_MS = Number(process.env.BUILD_CLONE_TIMEOUT_MS) || 5 * 60_000;
const BUILD_TIMEOUT_MS = Number(process.env.BUILD_TIMEOUT_MS) || 30 * 60_000;

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,255}$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;
export const BUILD_ARG_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SENSITIVE_BUILD_ARG_NAME_PATTERN = /(secret|password|token|credential|private|passphrase|(?:api|access)[_-]?key|auth)/i;
const MAX_BUILD_ARGS = 32;
const MAX_BUILD_ARG_VALUE_LENGTH = 4096;

export class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildError";
  }
}

/** Lowercase docker-safe slug: [a-z0-9-], no leading/trailing dashes, max 40 chars, "x" if empty. */
export function slugify(value: unknown, maxLength = 40): string {
  const slug = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || "x";
}

/**
 * Validates a repo-relative path (dockerfilePath / buildContext).
 * Returns the normalized POSIX path ("." for the repo root) or null when invalid:
 * absolute paths, drive letters, "..", NUL/control chars, backslashes, or > 255 chars.
 */
export function normalizeRelativePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("~")) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("..") || path.posix.isAbsolute(normalized)) return null;
  return normalized === "" ? "." : normalized;
}

/** Resolves a validated relative path inside root. Throws BuildError if it escapes root. */
export function resolveInside(root: string, relativePath: unknown, label = "path"): string {
  const normalized = normalizeRelativePath(relativePath);
  if (normalized === null) {
    throw new BuildError(`Invalid ${label} "${relativePath}": must be a relative path inside the repository`);
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, ...normalized.split("/"));
  const rel = path.relative(base, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BuildError(`Invalid ${label} "${relativePath}": resolves outside the repository`);
  }
  return resolved;
}

export function isValidOwner(value: unknown): value is string {
  return typeof value === "string" && OWNER_PATTERN.test(value);
}

export function isValidRepo(value: unknown): value is string {
  return typeof value === "string" && REPO_PATTERN.test(value) && value !== "." && value !== "..";
}

export function isValidBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    BRANCH_PATTERN.test(value) &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.endsWith(".lock") &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

export function isValidCommitSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

export function isSafeBuildArgName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    BUILD_ARG_NAME_PATTERN.test(value) &&
    !SENSITIVE_BUILD_ARG_NAME_PATTERN.test(value)
  );
}

/** Build arguments are public build-time configuration, never secret storage. */
export function normalizeBuildArgs(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new BuildError("Docker build arguments must be a key/value object");
  }

  const entries = Object.entries(value);
  if (entries.length > MAX_BUILD_ARGS) throw new BuildError("Too many Docker build arguments");

  const normalized: Record<string, string> = {};
  for (const [key, argument] of entries) {
    if (!isSafeBuildArgName(key)) {
      throw new BuildError("Docker build argument names must be safe and must not identify secrets");
    }
    if (
      typeof argument !== "string" ||
      argument.length > MAX_BUILD_ARG_VALUE_LENGTH ||
      /[\x00-\x1f\x7f]/.test(argument)
    ) {
      throw new BuildError(`Invalid Docker build argument "${key}"`);
    }
    normalized[key] = argument;
  }
  return normalized;
}

export function buildArgArgs(value: unknown): string[] {
  return Object.entries(normalizeBuildArgs(value)).flatMap(([key, argument]) => [
    "--build-arg",
    `${key}=${argument}`,
  ]);
}

/** Image tag: devforge/<projectSlug>-<serviceSlug>:<sha12 | deploymentId8>. */
export function buildImageTag({
  project,
  service,
  deployment,
  commitSha,
}: {
  project?: { name?: string | null } | null;
  service?: { name?: string | null } | null;
  deployment?: { id?: string | null } | null;
  commitSha?: string | null;
}): string {
  const repo = `devforge/${slugify(project?.name)}-${slugify(service?.name)}`;
  const tag = isValidCommitSha(commitSha)
    ? commitSha.toLowerCase().slice(0, 12)
    : slugify(String(deployment?.id ?? "").replace(/-/g, "").slice(0, 8), 8);
  return `${repo}:${tag}`;
}

/** Env var through which the git child process receives the token (never argv, never a file). */
export const GIT_TOKEN_ENV = "DEVFORGE_GIT_TOKEN";

/**
 * GIT_ASKPASS helper script for the given platform. It contains no secret: it just prints the
 * token from the child's environment (readable only by the same user/root, unlike argv).
 * Returns { fileName, contents, mode }.
 */
export function buildAskpassScript(platform: NodeJS.Platform = process.platform): AskpassScript {
  if (platform === "win32") {
    return { fileName: "askpass.cmd", contents: `@echo %${GIT_TOKEN_ENV}%\r\n`, mode: 0o700 };
  }
  return {
    fileName: "askpass.sh",
    contents: `#!/bin/sh\nprintf '%s\\n' "$${GIT_TOKEN_ENV}"\n`,
    mode: 0o700,
  };
}

/** Clone URL. With auth, the fixed username goes in the URL (not secret); git asks GIT_ASKPASS for the password. */
export function buildRepoUrl(owner: string, repo: string, { withUsername = false }: { withUsername?: boolean } = {}): string {
  return `https://${withUsername ? "x-access-token@" : ""}github.com/${owner}/${repo}.git`;
}

/**
 * Env for git child processes. With an askpass path + token: git asks the script for the password,
 * the script echoes the token from env. Without: anonymous, prompts disabled.
 */
export function buildGitEnv({
  askpassPath = null,
  token = null,
}: { askpassPath?: string | null; token?: string | null } = {}): Record<string, string> {
  const base = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  if (askpassPath && token) return { ...base, GIT_ASKPASS: askpassPath, [GIT_TOKEN_ENV]: token };
  return { ...base, GIT_ASKPASS: "" };
}

const truncateLine = (line: string): string =>
  line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}... [truncated]` : line;

function makeRedactor(secrets: unknown[]): Redactor {
  const list = secrets.filter((s): s is string => typeof s === "string" && s.length > 0);
  return (text: unknown) => {
    let out = String(text ?? "");
    for (const secret of list) out = out.split(secret).join("***");
    return out.replace(/(authorization:\s*)(basic|bearer|token)\s+\S+/gi, "$1$2 ***");
  };
}

/**
 * Runs a command without a shell; streams redacted lines to onLine.
 * Resolves {code, stderrTail, aborted}.
 */
function runCommand(
  command: string,
  args: string[],
  { cwd, onLine, redact, signal, timeoutMs, env }: RunCommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, stderrTail: "", aborted: true });
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        env: { ...process.env, ...env },
      });
    } catch (error) {
      resolve({ code: -1, stderrTail: redact(errorField(error, "message") ?? String(error)), aborted: false });
      return;
    }

    let aborted = false;
    let stderrTail = "";
    const buffers: Record<StreamName, string> = { stdout: "", stderr: "" };

    const emit = (line: string) => {
      const clean = redact(line);
      if (clean.trim()) onLine?.(truncateLine(clean));
    };

    const handle = (name: StreamName) => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (name === "stderr") stderrTail = (stderrTail + text).slice(-2000);
      buffers[name] += text;
      const lines = buffers[name].split(/\r?\n|\r/);
      buffers[name] = lines.pop() ?? ""; // split() always returns at least one element
      for (const line of lines) emit(line);
    };
    child.stdout.on("data", handle("stdout"));
    child.stderr.on("data", handle("stderr"));

    const kill = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 5_000).unref();
      } catch {
        // already exited
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(kill, timeoutMs);

    const finish = (code: number) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const names: StreamName[] = ["stdout", "stderr"];
      for (const name of names) {
        if (buffers[name]) emit(buffers[name]);
        buffers[name] = "";
      }
      resolve({ code, stderrTail: redact(stderrTail), aborted });
    };
    child.on("error", (error: Error) => {
      stderrTail += error?.message ?? String(error);
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
  });
}

async function getTokenOrNull(userId: string): Promise<string | null> {
  try {
    const { getAccessTokenForUser } = await import("./github.js");
    return await getAccessTokenForUser(userId);
  } catch {
    return null;
  }
}

const lastLine = (text: unknown): string =>
  String(text ?? "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop() ?? "";

/**
 * Clones the project's GitHub repo and runs `docker build`. Returns the image tag.
 * Throws BuildError (message safe to show; tokens redacted). Throws an Error with
 * .aborted = true when the signal aborts.
 *
 */
export async function buildImage({
  deployment,
  service,
  project,
  userId,
  commitSha,
  emitLog,
  signal,
}: BuildImageOptions): Promise<string> {
  const owner = project?.githubOwner;
  const repo = project?.githubRepository;
  const branch = project?.githubBranch || "main";

  if (!isValidOwner(owner)) throw new BuildError("Invalid GitHub owner on project");
  if (!isValidRepo(repo)) throw new BuildError("Invalid GitHub repository on project");
  if (!isValidBranch(branch)) throw new BuildError("Invalid GitHub branch on project");
  if (commitSha != null && !isValidCommitSha(commitSha)) throw new BuildError("Invalid commit SHA");
  if (!deployment?.id || !/^[A-Za-z0-9-]+$/.test(deployment.id)) throw new BuildError("Invalid deployment id");
  const buildArgs = normalizeBuildArgs(service?.buildArgs);

  // Serialize log writes so events keep their order.
  let logChain: Promise<unknown> = Promise.resolve();
  const emit = (line: string) => {
    logChain = logChain.then(() => emitLog?.(line)).catch(() => {});
  };

  const checkAbort = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error("Build cancelled"), { aborted: true });
    }
  };

  const token = await getTokenOrNull(userId);
  const secrets: string[] = [];
  if (token) {
    // Defense in depth: the token is no longer on any command line, but keep redacting it (and its
    // Basic-auth form) in case git or a remote ever echoes it.
    secrets.push(token, Buffer.from(`x-access-token:${token}`, "utf8").toString("base64"));
  }
  secrets.push(...Object.values(buildArgs));
  const redact = makeRedactor(secrets);
  // Empty credential.helper resets the helper list so stored/system helpers (e.g. GCM) are neither
  // consulted nor handed the token to store.
  const gitConfig = ["-c", "credential.helper="];
  const authUrl = buildRepoUrl(owner, repo, { withUsername: Boolean(token) });
  const cleanUrl = buildRepoUrl(owner, repo);

  const root = path.join(os.tmpdir(), "devforge-builds");
  const workdir = path.join(root, deployment.id);
  const repoDir = path.join(workdir, "repo");
  const imageTag = buildImageTag({ project, service, deployment, commitSha });

  // Clone (+ optional commit fetch). With a token, git gets the password from a GIT_ASKPASS script
  // that echoes $DEVFORGE_GIT_TOKEN from its env; the script lives in a private temp dir only for
  // the duration of the git calls.
  const fetchSource = async (gitEnv: Record<string, string>) => {
    emit(`Cloning ${owner}/${repo} (branch ${branch})${token ? "" : " anonymously (no GitHub account connected)"}`);
    const clone = await runCommand(
      "git",
      [...gitConfig, "clone", "--depth", "50", "--branch", branch, "--single-branch", authUrl, repoDir],
      { cwd: workdir, onLine: emit, redact, signal, timeoutMs: CLONE_TIMEOUT_MS, env: gitEnv },
    );
    checkAbort();
    if (clone.code !== 0) {
      const hint = token ? "" : " (repository may be private: connect a GitHub account)";
      throw new BuildError(`git clone failed${hint}: ${lastLine(clone.stderrTail)}`);
    }

    const gitOpts = { cwd: repoDir, onLine: emit, redact, signal, timeoutMs: CLONE_TIMEOUT_MS, env: gitEnv };
    if (token) {
      // Don't persist the username in .git/config (it is copied into the build context).
      const setUrl = await runCommand("git", ["remote", "set-url", "origin", cleanUrl], gitOpts);
      checkAbort();
      if (setUrl.code !== 0) throw new BuildError(`Unable to reset origin URL: ${lastLine(setUrl.stderrTail)}`);
    }

    if (commitSha) {
      let checkout = await runCommand("git", ["checkout", "--detach", commitSha], gitOpts);
      checkAbort();
      if (checkout.code !== 0) {
        emit(`Commit ${commitSha.slice(0, 12)} not in shallow history; fetching it`);
        // Fetch by URL (origin no longer carries the username needed for askpass auth).
        const fetch = await runCommand("git", [...gitConfig, "fetch", "--depth", "1", authUrl, commitSha], gitOpts);
        checkAbort();
        if (fetch.code !== 0) {
          throw new BuildError(`Unable to fetch commit ${commitSha}: ${lastLine(fetch.stderrTail)}`);
        }
        checkout = await runCommand("git", ["checkout", "--detach", commitSha], gitOpts);
        checkAbort();
        if (checkout.code !== 0) {
          throw new BuildError(`Unable to check out commit ${commitSha}: ${lastLine(checkout.stderrTail)}`);
        }
      }
      emit(`Checked out ${commitSha.slice(0, 12)}`);
    }
  };

  try {
    await rm(workdir, { recursive: true, force: true });
    await mkdir(workdir, { recursive: true });
    checkAbort();

    if (token) {
      const askpass = buildAskpassScript();
      await withTempSecretFile(
        askpass.contents,
        (askpassPath) => fetchSource(buildGitEnv({ askpassPath, token })),
        { fileName: askpass.fileName, mode: askpass.mode },
      );
    } else {
      await fetchSource(buildGitEnv());
    }

    const contextDir = resolveInside(repoDir, service?.buildContext ?? ".", "buildContext");
    const dockerfile = resolveInside(repoDir, service?.dockerfilePath || "Dockerfile", "dockerfilePath");
    try {
      const info = await stat(contextDir);
      if (!info.isDirectory()) throw new Error("not a directory");
    } catch {
      throw new BuildError(`Build context "${service?.buildContext ?? "."}" does not exist in the repository`);
    }
    try {
      await access(dockerfile);
      if (!(await stat(dockerfile)).isFile()) throw new Error("not a file");
    } catch {
      throw new BuildError(`Dockerfile "${service?.dockerfilePath || "Dockerfile"}" not found in the repository`);
    }

    emit(`Building image ${imageTag}`);
    const build = await runCommand(
      "docker",
      [
        "build",
        "-f",
        dockerfile,
        "-t",
        imageTag,
        "--label",
        `devforge.deployment=${deployment.id}`,
        ...buildArgArgs(buildArgs),
        contextDir,
      ],
      { cwd: repoDir, onLine: emit, redact, signal, timeoutMs: BUILD_TIMEOUT_MS, env: { DOCKER_BUILDKIT: "1" } },
    );
    checkAbort();
    if (build.code !== 0) {
      throw new BuildError(`docker build failed: ${lastLine(build.stderrTail) || `exit code ${build.code}`}`);
    }
    emit(`Built image ${imageTag}`);
    return imageTag;
  } catch (error) {
    if (errorField(error, "aborted") || error instanceof BuildError) throw error;
    throw new BuildError(redact(errorField(error, "message") ?? "Build failed"));
  } finally {
    await logChain;
    await rm(workdir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch((error: unknown) => {
      console.error(`Unable to remove build workdir ${workdir}:`, errorField(error, "message"));
    });
  }
}
