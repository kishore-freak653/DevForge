/**
 * Integration test harness: boots the real Express app + embedded deployment worker in-process against
 * TEST_DATABASE_URL, and provides an HTTP client with a cookie jar plus DB helpers.
 *
 * Env is configured at import time, BEFORE any src module is loaded (src modules are imported
 * dynamically from startTestServer()/db()), because several of them read process.env at load time.
 *
 * Only active under `npm run test:integration` (guard.ts sets DEVFORGE_INTEGRATION). Under `npm test`
 * the test files see `integrationEnabled === false` and skip themselves.
 */
import { after, before } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { PrismaClient } from "@prisma/client";

export const CLIENT_ORIGIN = "http://localhost:3000";
const ALLOWED_CLIENT_ORIGINS = `${CLIENT_ORIGIN},https://motorconnect.site`;

export const integrationEnabled = process.env.DEVFORGE_INTEGRATION === "1";
/** Pass to describe(..., { skip }) so `npm test` reports these suites as skipped. */
export const skip = integrationEnabled ? false : "integration test: run `npm run test:integration` with TEST_DATABASE_URL";

if (integrationEnabled) {
  const url = process.env.TEST_DATABASE_URL ?? "";
  // Belt and braces (guard.ts already checked): never let DATABASE_URL point anywhere but a test db.
  if (!new URL(url).pathname.toLowerCase().includes("test")) {
    throw new Error("TEST_DATABASE_URL must name a test database");
  }
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: url,
    JWT_SECRET: "integration-test-jwt-secret-0123456789abcdef0123456789abcdef",
    ENCRYPTION_KEY: "integration-test-encryption-key-0123456789abcdef",
    DEPLOY_DRIVER: "simulate",
    EMBEDDED_WORKER: "true",
    CLIENT_ORIGIN: ALLOWED_CLIENT_ORIGINS,
    DEPLOY_SIMULATE_DELAY_MS: "50",
    // Only the startup pass runs during a test file; tests call runReconciliation() directly.
    RECONCILE_INTERVAL_MS: String(60 * 60_000),
    DEPLOY_STOP_WAIT_MS: "1000",
    WORKER_SHUTDOWN_TIMEOUT_MS: "10000",
    PUBLIC_API_URL: "",
    TRUST_PROXY: "false",
  });
  delete process.env.ENCRYPTION_KEYS;
  delete process.env.ACCESS_TOKEN_TTL;
  delete process.env.REFRESH_TOKEN_TTL_DAYS;
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

export interface TestServer {
  baseUrl: string;
  close(): Promise<void>;
}

/** Starts app + queue + embedded worker on an ephemeral port. close() tears everything down. */
export async function startTestServer(): Promise<TestServer> {
  if (!integrationEnabled) throw new Error("integration tests are disabled");
  const [{ default: app }, queue, { startWorker }, listener, { prisma }] = await Promise.all([
    import("../../src/app.js"),
    import("../../src/lib/queue.js"),
    import("../../src/worker.js"),
    import("../../src/lib/pgListener.js"),
    import("../../src/lib/prisma.js"),
  ]);

  await queue.startQueue();
  const worker = await startWorker({ ownsQueue: false });

  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  const { port } = server.address() as AddressInfo;

  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Open SSE streams / keep-alive sockets would keep close() pending forever.
        server.closeAllConnections();
      });
      await worker.stop();
      await queue.stopQueue({ graceful: true, timeoutMs: 5_000 });
      await listener.closeListener();
      await prisma.$disconnect();
    },
  };
}

export interface SuiteContext {
  baseUrl: string;
  server: TestServer;
}

/**
 * Call inside describe(): starts the server and resets the DB before the suite, tears down after.
 * The returned object is filled in by the before() hook.
 */
export function useTestServer(): SuiteContext {
  const ctx = {} as SuiteContext;
  before(async () => {
    ctx.server = await startTestServer();
    ctx.baseUrl = ctx.server.baseUrl;
    await resetDb();
  });
  after(async () => {
    await ctx.server?.close();
  });
  return ctx;
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

/** The app's Prisma client (pointed at the test database). */
export async function db(): Promise<PrismaClient> {
  const { prisma } = await import("../../src/lib/prisma.js");
  return prisma;
}

const KEEP_TABLES = new Set(["_prisma_migrations"]);

/** TRUNCATEs every app table in the public schema (not pgboss.*, not _prisma_migrations). */
export async function resetDb(): Promise<void> {
  const prisma = await db();
  const rows = await prisma.$queryRaw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
  const tables = rows.map((r) => r.table_name).filter((t) => !KEEP_TABLES.has(t));
  if (tables.length === 0) return;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"public"."${t.replace(/"/g, '""')}"`).join(", ")} CASCADE`);
}

/** Clears rate-limit counters (auth routes allow 10 requests / 15 min per IP). */
export async function resetRateLimits(): Promise<void> {
  const prisma = await db();
  await prisma.$executeRawUnsafe(`TRUNCATE "RateLimitBucket"`);
}

// ---------------------------------------------------------------------------
// HTTP client with cookie jar
// ---------------------------------------------------------------------------

interface StoredCookie {
  value: string;
  path: string;
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  // Response bodies are asserted field by field in the tests.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  text: string;
}

export interface RequestOptions {
  body?: unknown;
  /** Raw body string (sent as-is, Content-Type defaults to application/json unless overridden). */
  rawBody?: string;
  headers?: Record<string, string>;
  /** Set to false to omit the Origin header. */
  origin?: string | false;
  /** Set to false to not send cookies. */
  cookies?: boolean;
  signal?: AbortSignal;
}

export class TestClient {
  readonly jar = new Map<string, StoredCookie>();

  constructor(readonly baseUrl: string) {}

  /** A new client sharing nothing with this one. */
  fork(): TestClient {
    return new TestClient(this.baseUrl);
  }

  /** Copies another client's cookies (e.g. to replay an old token). */
  copyCookiesFrom(other: TestClient): this {
    this.jar.clear();
    for (const [name, cookie] of other.jar) this.jar.set(name, { ...cookie });
    return this;
  }

  cookie(name: string): string | undefined {
    return this.jar.get(name)?.value;
  }

  setCookie(name: string, value: string, path = "/"): void {
    this.jar.set(name, { value, path });
  }

  cookieHeader(pathname: string): string {
    return [...this.jar]
      .filter(([, c]) => pathname === c.path || pathname.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`))
      .map(([name, c]) => `${name}=${c.value}`)
      .join("; ");
  }

  private storeCookies(headers: Headers): void {
    for (const line of headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let path = "/";
      let expired = value === "";
      for (const attr of attrs) {
        const [k, ...v] = attr.trim().split("=");
        const key = k.toLowerCase();
        const val = v.join("=");
        if (key === "path") path = val || "/";
        if (key === "max-age" && Number(val) <= 0) expired = true;
        if (key === "expires" && new Date(val).getTime() <= Date.now()) expired = true;
      }
      if (expired) this.jar.delete(name);
      else this.jar.set(name, { value, path });
    }
  }

  async fetch(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(path, this.baseUrl);
    const headers: Record<string, string> = {};
    if (options.origin !== false) headers.Origin = options.origin ?? CLIENT_ORIGIN;
    let body: string | undefined;
    if (options.rawBody !== undefined) body = options.rawBody;
    else if (options.body !== undefined) body = JSON.stringify(options.body);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (options.cookies !== false) {
      const cookie = this.cookieHeader(url.pathname);
      if (cookie) headers.Cookie = cookie;
    }
    Object.assign(headers, options.headers ?? {});
    const response = await fetch(url, { method, headers, body, redirect: "manual", signal: options.signal });
    this.storeCookies(response.headers);
    return response;
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const response = await this.fetch(method, path, options);
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, headers: response.headers, body, text };
  }

  get(path: string, options?: RequestOptions) {
    return this.request("GET", path, options);
  }
  post(path: string, body?: unknown, options?: RequestOptions) {
    return this.request("POST", path, { ...options, body });
  }
  patch(path: string, body?: unknown, options?: RequestOptions) {
    return this.request("PATCH", path, { ...options, body });
  }
  put(path: string, body?: unknown, options?: RequestOptions) {
    return this.request("PUT", path, { ...options, body });
  }
  delete(path: string, options?: RequestOptions) {
    return this.request("DELETE", path, options);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let userCounter = 0;

export interface TestUser {
  client: TestClient;
  user: { id: string; name: string; email: string };
  email: string;
  password: string;
}

/** Registers a fresh user and logs in; the returned client holds its auth cookies. */
export async function createUserAndLogin(baseUrl: string, overrides: { name?: string; email?: string; password?: string } = {}): Promise<TestUser> {
  userCounter += 1;
  const email = overrides.email ?? `user${userCounter}-${process.pid}-${Date.now()}@example.test`;
  const password = overrides.password ?? "correct-horse-battery";
  const name = overrides.name ?? `User ${userCounter}`;
  const client = new TestClient(baseUrl);
  const registered = await client.post("/auth/register", { name, email, password });
  if (registered.status !== 201) throw new Error(`register failed: ${registered.status} ${registered.text}`);
  const login = await client.post("/auth/login", { email, password });
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${login.text}`);
  return { client, user: login.body.user, email, password };
}

/** Creates a project (and optionally env + service) through the API. */
export async function createProject(client: TestClient, overrides: Record<string, unknown> = {}) {
  const res = await client.post("/api/projects", {
    name: "Demo",
    githubOwner: "acme",
    githubRepository: "demo",
    githubBranch: "main",
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`create project failed: ${res.status} ${res.text}`);
  return res.body.project as { id: string; name: string; githubOwner: string; githubRepository: string; githubBranch: string };
}

export async function createEnvironment(client: TestClient, projectId: string, body: Record<string, unknown> = {}) {
  const res = await client.post(`/api/projects/${projectId}/environments`, { name: "production", ...body });
  if (res.status !== 201) throw new Error(`create environment failed: ${res.status} ${res.text}`);
  return res.body.environment as { id: string; name: string; autoDeploy: boolean };
}

export async function createService(client: TestClient, projectId: string, body: Record<string, unknown> = {}) {
  const res = await client.post(`/api/projects/${projectId}/services`, { name: "web", imageName: "nginx:1.27", ...body });
  if (res.status !== 201) throw new Error(`create service failed: ${res.status} ${res.text}`);
  return res.body.service as { id: string; name: string; sourceType: string };
}

export const TERMINAL_STATUSES = ["RUNNING", "FAILED", "STOPPED", "ROLLED_BACK"];

/** Polls GET deployment until its status is one of `statuses` (default: any settled status). */
export async function waitForDeployment(
  client: TestClient,
  projectId: string,
  deploymentId: string,
  statuses: string[] = TERMINAL_STATUSES,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  let last: ApiResponse | undefined;
  while (Date.now() < deadline) {
    last = await client.get(`/api/projects/${projectId}/deployments/${deploymentId}`);
    if (last.status === 200 && statuses.includes(last.body.deployment.status)) return last.body.deployment;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`deployment ${deploymentId} did not reach ${statuses.join("/")}: last ${last?.status} ${last?.text}`);
}

/** Polls until fn() returns a truthy value. */
export async function eventually<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}
