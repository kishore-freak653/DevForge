import type { Response } from "express";
import { prisma } from "../lib/prisma.js";
import { decrypt } from "../lib/crypto.js";

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "DevForge";

/** Subset of GitHub's "get a commit" response that getLatestCommit reads. */
interface GitHubCommitResponse {
  sha: string;
  commit?: { message?: string } | null;
}

export interface LatestCommit {
  sha: string;
  message: string;
}

export class GitHubError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

/** Returns the missing GitHub OAuth env var names (empty array if fully configured). */
export function getMissingGitHubConfig(): string[] {
  return ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_CALLBACK_URL"].filter(
    (name) => !process.env[name]
  );
}

/** Decrypted access token for a user. Throws GitHubError(404) if not connected. */
export async function getAccessTokenForUser(userId: string): Promise<string> {
  const account = await prisma.gitHubAccount.findUnique({ where: { userId } });
  if (!account) {
    throw new GitHubError(404, "GitHub account not connected");
  }
  try {
    return decrypt(account.accessToken);
  } catch (error) {
    console.error("Unable to decrypt GitHub token:", error);
    throw new GitHubError(401, "GitHub token invalid, reconnect");
  }
}

/**
 * Performs an authenticated GitHub REST API request and returns parsed JSON (null for 204).
 * `path` is e.g. "/user" or a full https://api.github.com URL. T is the caller's expectation of
 * the response shape; it is not validated.
 */
export async function githubRequest<T = unknown>(token: string, path: string, options: RequestInit = {}): Promise<T | null> {
  const url = path.startsWith("http") ? path : `${GITHUB_API}${path}`;
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });
  } catch (error) {
    console.error("GitHub request failed:", error);
    throw new GitHubError(502, "Unable to reach GitHub");
  }

  if (response.ok) {
    if (response.status === 204) return null;
    // Unvalidated JSON: the caller states the expected shape via T.
    return (await response.json()) as T;
  }

  let ghMessage = "";
  try {
    const body: unknown = await response.json();
    const message = body && typeof body === "object" && "message" in body ? body.message : undefined;
    ghMessage = typeof message === "string" ? message : "";
  } catch {
    // ignore non-JSON error bodies
  }

  if (response.status === 401) {
    throw new GitHubError(401, "GitHub token invalid, reconnect");
  }
  if (response.status === 403 || response.status === 429) {
    if (response.headers.get("x-ratelimit-remaining") === "0" || response.status === 429) {
      throw new GitHubError(429, "GitHub rate limit exceeded, try again later");
    }
    throw new GitHubError(403, ghMessage || "GitHub access forbidden");
  }
  if (response.status === 404) {
    throw new GitHubError(404, "GitHub resource not found");
  }
  if (response.status === 409) {
    throw new GitHubError(409, ghMessage || "GitHub repository is empty or conflicted");
  }
  if (response.status === 422) {
    throw new GitHubError(422, ghMessage || "Invalid GitHub request");
  }
  throw new GitHubError(502, `GitHub API error (${response.status})`);
}

/** Latest commit on a branch for the user's connected account -> {sha, message}. */
export async function getLatestCommit(userId: string, owner: string, repo: string, branch: string): Promise<LatestCommit> {
  const token = await getAccessTokenForUser(userId);
  const commit = await githubRequest<GitHubCommitResponse>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(branch)}`
  );
  // This endpoint never answers 204; a null body would throw here exactly as the JS did.
  return {
    sha: commit!.sha,
    message: commit!.commit?.message ?? "",
  };
}

/** Maps any error to an HTTP status + {error} body. */
export function sendGitHubError(res: Response, error: unknown, fallback = "GitHub request failed"): Response {
  if (error instanceof GitHubError) {
    return res.status(error.status).json({ error: error.message });
  }
  return res.status(500).json({ error: fallback });
}
