import { randomBytes, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { prisma } from "../lib/prisma.js";
import { encrypt } from "../lib/crypto.js";
import { logAudit } from "../lib/audit.js";
import { HttpError, conflict, isUniqueViolation, notFound, badRequest, serviceUnavailable } from "../lib/http.js";
import { requireUserId } from "../middleware/auth.middleware.js";
import { GitHubError, getAccessTokenForUser, getMissingGitHubConfig, githubRequest } from "../services/github.js";

const STATE_COOKIE = "gh_oauth_state";
const STATE_MAX_AGE_MS = 10 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const ALREADY_LINKED = "This GitHub account is already linked to another user";
const NOT_CONFIGURED = "GitHub integration is not configured";

interface GitHubUser {
  id: number | string;
  login: string;
}

interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  owner?: { login?: string };
  private: boolean;
  default_branch: string;
  html_url: string;
  updated_at: string;
}

interface GitHubBranch {
  name: string;
  commit?: { sha?: string };
}

interface TokenResponse {
  access_token?: string;
  error?: string;
}

function stateCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/github",
  };
}

function clientRedirect(res: Response, status: "connected" | "error"): void {
  const configured = String(process.env.CLIENT_ORIGIN || "")
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const localOrigin = configured.find((entry) => entry === "http://localhost:3000");
  const publicOrigin = configured.find((entry) => entry.startsWith("https://"));
  const origin = process.env.NODE_ENV === "production"
    ? (publicOrigin || configured[0] || "http://localhost:3000")
    : (localOrigin || configured[0] || "http://localhost:3000");
  res.redirect(`${origin}/settings?github=${status}`);
}

function readCookie(req: Request, name: string): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const parsed = cookies?.[name];
  if (typeof parsed === "string") return parsed;
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** GitHubError -> HttpError with its status/message; anything else -> 500 with `fallback`. */
function toHttpError(error: unknown, fallback: string): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof GitHubError) return new HttpError(error.status, error.message, { cause: error });
  return new HttpError(500, fallback, { cause: error });
}

/** GET /api/github/connect: sets the OAuth state cookie and redirects to GitHub. */
export const connect: RequestHandler = (_req, res) => {
  if (getMissingGitHubConfig().length) throw serviceUnavailable(NOT_CONFIGURED);

  const state = randomBytes(32).toString("hex");
  res.cookie(STATE_COOKIE, state, { ...stateCookieOptions(), maxAge: STATE_MAX_AGE_MS });

  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID ?? "",
    redirect_uri: process.env.GITHUB_CALLBACK_URL ?? "",
    scope: "repo read:user",
    state,
    allow_signup: "true",
  });
  res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
};

/**
 * GET /api/github/callback: verifies state (constant time), exchanges the code and links the account.
 * Redirects to the client (?github=connected|error); 409 JSON when the GitHub account belongs to another user.
 */
export const callback: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const expectedState = readCookie(req, STATE_COOKIE);
  res.clearCookie(STATE_COOKIE, stateCookieOptions());

  if (getMissingGitHubConfig().length) throw serviceUnavailable(NOT_CONFIGURED);

  const { code, state, error: oauthError } = req.query;
  if (oauthError) return clientRedirect(res, "error");
  if (typeof code !== "string" || !code || typeof state !== "string" || !safeEqual(state, expectedState)) {
    return clientRedirect(res, "error");
  }

  try {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "DevForge",
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: process.env.GITHUB_CALLBACK_URL,
      }),
    });
    const tokenData = (await tokenResponse.json().catch(() => ({}))) as TokenResponse | null;
    const accessToken = tokenData?.access_token;
    if (!tokenResponse.ok || !accessToken) {
      console.error("GitHub token exchange failed:", tokenData?.error || tokenResponse.status);
      return clientRedirect(res, "error");
    }

    const ghUser = await githubRequest<GitHubUser>(accessToken, "/user");
    if (!ghUser) throw new Error("GitHub /user returned no body");
    const githubUserId = String(ghUser.id);
    const githubUsername = ghUser.login;

    const existing = await prisma.gitHubAccount.findUnique({ where: { githubUserId } });
    if (existing && existing.userId !== userId) throw conflict(ALREADY_LINKED);

    const data = { githubUserId, githubUsername, accessToken: encrypt(accessToken) };
    const account = await prisma.gitHubAccount.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });

    await logAudit({
      userId,
      action: "GITHUB_CONNECTED",
      entityType: "GitHubAccount",
      entityId: account.id ?? githubUserId,
      details: { githubUsername },
    });

    return clientRedirect(res, "connected");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isUniqueViolation(error)) throw conflict(ALREADY_LINKED);
    console.error("GitHub callback error:", error);
    return clientRedirect(res, "error");
  }
};

/** GET /api/github/status -> { connected, githubUsername } (unchanged shape). */
export const status: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const account = await prisma.gitHubAccount.findUnique({ where: { userId }, select: { githubUsername: true } });
  res.json({ connected: Boolean(account), githubUsername: account?.githubUsername ?? null });
};

/** DELETE /api/github/disconnect */
export const disconnect: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const account = await prisma.gitHubAccount.findUnique({ where: { userId } });
  if (!account) throw notFound("GitHub account not connected");
  await prisma.gitHubAccount.delete({ where: { userId } });

  await logAudit({
    userId,
    action: "GITHUB_DISCONNECTED",
    entityType: "GitHubAccount",
    entityId: account.id ?? account.githubUserId,
    details: { githubUsername: account.githubUsername },
  });

  res.json({ success: true });
};

/** GET /api/github/repos?page=N -> array of repos (unchanged shape). */
export const listRepos: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const page = Number.parseInt(String(req.query.page), 10);
  const pageNum = Number.isInteger(page) && page > 0 ? page : 1;

  let repos: GitHubRepo[] | null;
  try {
    const token = await getAccessTokenForUser(userId);
    const params = new URLSearchParams({ per_page: "100", sort: "updated", page: String(pageNum) });
    repos = await githubRequest<GitHubRepo[]>(token, `/user/repos?${params.toString()}`);
  } catch (error) {
    console.error("GitHub list repos error:", error);
    throw toHttpError(error, "Unable to list GitHub repositories");
  }

  res.json(
    (repos || []).map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      owner: r.owner?.login,
      private: r.private,
      defaultBranch: r.default_branch,
      htmlUrl: r.html_url,
      updatedAt: r.updated_at,
    })),
  );
};

/** GET /api/github/repos/:owner/:repo/branches -> [{ name, sha }] (unchanged shape). */
export const listBranches: RequestHandler = async (req, res) => {
  const userId = requireUserId(req);
  const { owner = "", repo = "" } = req.params as Record<string, string | undefined>;
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) throw badRequest("Invalid owner or repository name");

  let branches: GitHubBranch[] | null;
  try {
    const token = await getAccessTokenForUser(userId);
    branches = await githubRequest<GitHubBranch[]>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
    );
  } catch (error) {
    console.error("GitHub list branches error:", error);
    throw toHttpError(error, "Unable to list GitHub branches");
  }

  res.json((branches || []).map((b) => ({ name: b.name, sha: b.commit?.sha })));
};

export { GitHubError };
