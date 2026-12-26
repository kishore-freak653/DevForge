# DevForge

<!-- Replace OWNER/REPO once the repository is on GitHub. -->
[![CI](https://github.com/OWNER/REPO/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/OWNER/REPO/actions/workflows/ci.yml)

DevForge is a self-hostable developer platform for managing projects and their runtime setup in one place: environments, services, dependencies between services, encrypted environment variables, deployments, GitHub integration and an audit trail of every change.

## Repository structure

```
backend/          Express 5 API (Node 22, ESM, Prisma 7 + PostgreSQL)
  prisma/         Prisma schema and migrations
  src/            Application code (routes, controllers, services, middleware, lib)
  tests/          Unit tests (node:test)
frontend/         Next.js web app (runs on :3000)
infrastructure/  Infrastructure / deployment assets
```

## Quick start

### Option A: Docker Compose (backend + PostgreSQL)

```bash
cd backend
export JWT_SECRET="$(openssl rand -base64 48)"
export ENCRYPTION_KEY="$(openssl rand -base64 32)"
docker compose up --build
```

The API is served on http://localhost:5000 and PostgreSQL is exposed on host port 5433. Migrations run automatically on container start (`prisma migrate deploy`).

To also start CloudBeaver (database UI on http://localhost:8978):

```bash
docker compose --profile tools up
```

### Option B: Local development

Requires Node 22+ and a running PostgreSQL instance.

```bash
cd backend
cp .env.example .env        # then fill in the values
npm install
npm run db:migrate          # prisma migrate deploy
npm run dev                 # tsx watch, http://localhost:5000
```

Frontend:

```bash
cd frontend
npm install
npm run dev                 # http://localhost:3000
```

### Backend scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start with file watching (`tsx watch`) |
| `npm start` | Start the server |
| `npm run worker` | Start a standalone deployment worker (see [Deployment worker](#deployment-worker)) |
| `npm run worker:dev` | Standalone worker with file watching |
| `npm test` | Run unit tests (`node:test`, no database needed) |
| `npm run test:integration` | Run HTTP integration tests against `TEST_DATABASE_URL` (see [Testing](#testing)) |
| `npm run db:migrate` | Apply Prisma migrations |
| `npm run db:generate` | Regenerate the Prisma client |

## Environment variables (backend)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | - | PostgreSQL connection string |
| `JWT_SECRET` | yes | - | Secret used to sign auth JWTs (HS256) |
| `ENCRYPTION_KEY` | yes | - | Secret used to encrypt stored variables/tokens (AES-256-GCM) |
| `PORT` | no | `5000` | HTTP port |
| `NODE_ENV` | no | `development` | `production` enables secure cookies |
| `CLIENT_ORIGIN` | no | `http://localhost:3000,https://motorconnect.site` | Comma-separated allowed CORS/CSRF frontend origins |
| `GITHUB_CLIENT_ID` | for GitHub | - | GitHub OAuth app client ID |
| `GITHUB_CLIENT_SECRET` | for GitHub | - | GitHub OAuth app client secret |
| `GITHUB_CALLBACK_URL` | for GitHub | `http://localhost:5000/api/github/callback` | OAuth callback URL |
| `DEPLOY_DRIVER` | no | `simulate` | Deployment driver |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | compose only | `devforge` | Credentials for the compose PostgreSQL service |
| `PUBLIC_API_URL` | no | `http://localhost:5000` | Public URL of the API |
| `PROXY_ENABLED` | no | `false` | Route deployed services through Traefik |
| `PROXY_BASE_DOMAIN` | no | `localhost` | Base domain for service hostnames |
| `PROXY_NETWORK` | no | `devforge-proxy` | Docker network shared with Traefik |
| `PROXY_TLS` | no | `false` | Use HTTPS (`websecure` entrypoint + ACME) |
| `PROXY_CERT_RESOLVER` | no | `letsencrypt` | Traefik certificate resolver |
| `ACME_EMAIL` | compose, TLS | - | Let's Encrypt account email |
| `DOCKER_GID` | compose only | `0` | Group id of `/var/run/docker.sock`, added to the backend container |

See `backend/.env.example` for a template.

## Deployment worker

Deployments do not run inside the API request. The API creates the deployment row (serialised per
service+environment with a Postgres advisory lock) and enqueues a job on a durable
[pg-boss](https://github.com/timgit/pg-boss) queue (`deployments`, schema `pgboss` in the same database).
A worker process picks the job up and executes it.

- Local dev: `npm run dev` also starts an embedded worker (`EMBEDDED_WORKER` defaults to on), so one
  process is enough. To run them separately, set `EMBEDDED_WORKER=false` and start `npm run worker`
  (or `npm run worker:dev` with file watching) next to the API.
- Docker Compose: the `devforge` service runs the API only (`EMBEDDED_WORKER=false`); the `worker` service
  executes deploys and is the only service with the read/write Docker socket. API stop requests are
  forwarded to a worker through PostgreSQL. Scale with `docker compose up -d --scale worker=3`; deployment
  concurrency is per worker.
- Jobs are never retried (a half-done deploy must not silently restart). A crashed worker stops sending
  heartbeats, pg-boss fails its job, and the reconciler marks the deployment FAILED.
- Stop works from any API process: it aborts the run locally, or broadcasts a `deployment.stop` control
  message to the worker that owns it.
- On SIGINT/SIGTERM the worker stops taking jobs, waits for running deploys, then aborts the rest and
  marks them FAILED ("Worker shut down").

| Variable | Default | Description |
| --- | --- | --- |
| `EMBEDDED_WORKER` | `true` | Run the worker inside the API process. Set `false` when running `npm run worker` separately |
| `WORKER_CONCURRENCY` | `2` | Deployments executed in parallel per worker process |
| `WORKER_SHUTDOWN_TIMEOUT_MS` | `30000` | How long shutdown waits for running deploys before aborting them |
| `RECONCILE_INTERVAL_MS` | `60000` | Interval of the reconciler (orphaned deployments/containers); first pass runs at worker startup |
| `DEPLOY_STOP_WAIT_MS` | `5000` | How long a stop request waits for the owning worker before finalising an orphan itself |

## Routing & domains

With `PROXY_ENABLED=true`, every deployed service that has a `containerPort` is attached to the
`devforge-proxy` network and labeled for Traefik (started by `backend/docker-compose.yml`). Each service gets
`http://<service>-<environment>-<project>.<PROXY_BASE_DOMAIN>`; locally that is `*.localhost`, which browsers
resolve to 127.0.0.1. A service's custom `domain` is routed too and preferred as its URL. In production, use a
wildcard DNS record and `PROXY_TLS=true` with `ACME_EMAIL` for Let's Encrypt certificates. See
[infrastructure/README.md](infrastructure/README.md#routing--domains-traefik) for details and the Docker
socket security tradeoff.

For monorepo `REPO` services, set a repository-relative Dockerfile path and build context (for example
`backend/Dockerfile` / `backend` or `frontend/Dockerfile` / `frontend`). Per-service Docker build arguments
are public build-time configuration, separate from environment variables injected at runtime. Never pass
secrets as build arguments; use encrypted environment variables for runtime secrets. The frontend's
`NEXT_PUBLIC_API_URL` must be set as a build argument because Next.js embeds it in the browser bundle.

For an isolated staging worker/database/proxy setup, see
[infrastructure/docker-compose.staging.yml](infrastructure/docker-compose.staging.yml) and the safety notes in
[infrastructure/README.md](infrastructure/README.md#isolated-staging-infrastructure). Staging ingress binds
to loopback by default; keep it private or place a VPN/allowlist in front of it.

## API overview

Authentication uses an HTTP-only `access_token` cookie. All resource endpoints require an authenticated user.

| Area | Purpose |
| --- | --- |
| Auth | Register, log in, log out, current user |
| Projects | Create, list, update and delete projects |
| Environments | Per-project environments (e.g. development, staging, production) |
| Services | Services that make up a project |
| Dependencies | Dependency relationships between services |
| Variables | Environment variables per environment/service, encrypted at rest |
| Deployments | Trigger deployments and track their status/logs |
| GitHub | OAuth connection and repository linking |
| Audit logs | History of changes made within a project |

`GET /health` reports API and database status.

## Testing

```bash
cd backend
npm test                     # unit tests, no database needed
TEST_DATABASE_URL=postgresql://devforge:devforge@localhost:5433/devforge_test npm run test:integration
```

**Unit tests** (`tests/*.test.{js,ts}`) are pure and need no services.

**Integration tests** (`tests/integration/*.test.ts`) drive the real API over HTTP: each file boots the Express
app, pg-boss and the embedded deployment worker in-process on an ephemeral port (`DEPLOY_DRIVER=simulate`, 50 ms
simulated steps) and talks to it with a cookie-jar client that sends `Origin: http://localhost:3000`. They cover
auth/sessions/rate limits, tenant isolation (404 for every foreign resource), resource CRUD and conflicts,
encrypted variables, deployments (SSE, rollback, stop, reconciler), the GitHub webhook receiver and
CSRF/CORS/header checks. Files run one at a time (`--test-concurrency=1`) and each starts by truncating all app tables.

- `TEST_DATABASE_URL` is required and its database name must contain `test`; the runner refuses to start otherwise
  (it **truncates every table**, so never point it at a real database). The database must be migrated first:
  `DATABASE_URL=$TEST_DATABASE_URL npx prisma migrate deploy`.
- `JWT_SECRET`, `ENCRYPTION_KEY` and the other settings are fixed by `tests/integration/setup.ts`; `.env` is not needed.
- A dev server on :5000 can keep running; the tests never use it.
- `npm test` also matches the integration files but reports them as skipped.

## CI

GitHub Actions runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on every push to `main` and on every
pull request (a newer push cancels the in-progress run for the same ref; the token is read-only).

| Job | Where | What runs |
| --- | --- | --- |
| `backend` | `backend/`, with a `postgres:17` service (`devforge_test`) | `npm ci`, `prisma generate`, `prisma migrate deploy`, `npm run typecheck`, `npm test`, `npm run test:integration` |
| `frontend` | `frontend/` | `npm ci`, `npm run lint`, `next typegen` + `tsc --noEmit`, `npm run build` (`NEXT_PUBLIC_API_URL=http://localhost:5000`, `.next/cache` cached) |
| `docker` | `backend/Dockerfile` (after `backend` passes) | Buildx build of the backend image, not pushed, GitHub Actions layer cache |
| `security` | repo root | `npm audit --audit-level=high --omit=dev` for both packages (advisory for now), gitleaks secret scan of the full git history |

The backend job uses `JWT_SECRET` / `ENCRYPTION_KEY` dummy values defined inline in the workflow. They are
test-only, not secrets; no repository secrets are needed for CI. [Dependabot](.github/dependabot.yml) opens
grouped minor/patch updates (npm weekly; GitHub Actions and the backend Docker base image monthly).

Run the same checks locally:

```bash
cd backend && npm ci && npm run typecheck && npm test
TEST_DATABASE_URL=postgresql://devforge:devforge@localhost:5433/devforge_test npm run test:integration   # needs Postgres; db name must contain "test"
cd ../frontend && npm ci && npm run lint && npx next typegen && npx tsc --noEmit && npm run build
```

### One-time repository setup

1. **Remove the nested `frontend/.git` before creating the root repository.** `create-next-app` initialised
   `frontend/` as its own git repo. If it is still there when you run `git init` / `git add .` at the root,
   git records `frontend` as a gitlink (an empty submodule pointer) instead of its files, and the frontend CI
   job will fail because `frontend/` is empty on checkout. Delete it first (its history is only the
   create-next-app scaffold commit):
   ```bash
   rm -rf frontend/.git          # PowerShell: Remove-Item -Recurse -Force frontend/.git
   git init && git add . && git status   # frontend/ files should be listed individually
   ```
   If the gitlink was already committed: `git rm --cached frontend`, remove `frontend/.git`, then `git add frontend`.
2. Push to GitHub, then replace `OWNER/REPO` in the badge at the top of this file.
3. Optional: in branch protection for `main`, require the Backend, Frontend and Backend Docker image checks (job ids `backend`, `frontend`, `docker`).
   Once `npm audit` is clean, remove `continue-on-error` from the audit steps so `security` can be required too.
