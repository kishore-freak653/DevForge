# Infrastructure

DevForge deploys services as Docker containers on the same host as the backend.

## Runtime model

- The backend's deployment engine (`backend/src/services/deployer.ts`) drives the local `docker` CLI
  (no shell, args passed directly). It needs the `docker` binary on PATH and access to the daemon.
- A deployment targets one service in one environment. It runs `docker pull <image>`, then starts
  `replicas` containers named `devforge-<service>-<environment>-<id>[-n]`, with `--restart unless-stopped`,
  the label `devforge.deployment=<deploymentId>`, and the environment's variables decrypted and passed as `-e`.
- If the service has a `containerPort`, it is published to a random host port only when Traefik routing is
  disabled. With `PROXY_ENABLED=true`, containers join the configured proxy network and are not also
  exposed through random host ports. Health checks probe the configured `healthCheckPath` over that network;
  without proxy routing they use the random host port. Responses below HTTP 500 count as healthy, for up to 30s.
- ROLLING strategy: the new containers start and pass health checks before the previous RUNNING
  deployment's containers are removed. Any other strategy removes the old containers first.
  If the new deployment fails, its containers are removed and the previous one keeps running.
- Statuses: QUEUED -> BUILDING -> DEPLOYING -> HEALTH_CHECK -> RUNNING, or FAILED / STOPPED / ROLLED_BACK.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEPLOY_DRIVER` | auto | `simulate` forces the simulated driver; `docker` forces Docker. If unset, Docker is used when reachable, otherwise the simulated driver. |
| `DEPLOY_HEALTH_TIMEOUT_MS` | `30000` | Health check timeout per container. |
| `DEPLOY_SIMULATE_DELAY_MS` | `800` | Step delay for the simulated driver. |
| `DEPLOY_CONTAINER_MEMORY` | unset | Optional Docker memory cap for each deployed container (for example `512m`). |
| `DEPLOY_CONTAINER_CPUS` | unset | Optional Docker CPU quota for each deployed container (for example `1`). |
| `DEPLOY_CONTAINER_PIDS_LIMIT` | unset | Optional process limit for each deployed container. |

## Deployment worker

- Entry point `backend/src/worker.ts` (`npm run worker`); also embedded in the API unless `EMBEDDED_WORKER=false`.
- Queue: pg-boss queue `deployments` in schema `pgboss` of the app database. One job per deployment with
  `singletonKey = deploymentId`, `retryLimit: 0`, `expireInSeconds = BUILD_TIMEOUT_MS/1000 + 600`, and
  `heartbeatSeconds: 30` so a dead worker's job is failed quickly instead of waiting for expiry.
  `isDeploymentJobActive(id)` looks the job up by that key (`created`/`retry`/`active` = alive); the
  reconciler uses it to tell live deployments from orphans.
- Creation lock: `pg_advisory_xact_lock(hashtext('deploy:<serviceId>:<environmentId>'))` inside the
  transaction that checks for an active deployment and inserts the new one, so concurrent API processes
  cannot create two in-progress deployments for the same target. The job is enqueued after commit; if that
  fails the deployment is marked FAILED ("Unable to queue deployment") and the API answers 503.
- A worker skips a job whose deployment is no longer QUEUED (e.g. stopped while waiting).
- Only the worker needs the read/write Docker socket. The API requests stop/cleanup through PostgreSQL
  control messages and does not mount the socket. Traefik uses a read-only socket mount; read-only does
  not restrict Docker API operations.
- `WORKER_CONCURRENCY` (default 2), `WORKER_SHUTDOWN_TIMEOUT_MS` (30000), `RECONCILE_INTERVAL_MS` (60000).

## Limitations

- Single Docker host; the worker, build directory, images, and deployed containers are local to that host.
- `REPO` services are cloned from GitHub and built with Docker. Deployments in progress after a worker crash
  are reconciled and marked failed; they are not retried automatically.
- Service dependencies are stored but do not sequence deployments or wait for dependency readiness.
- Runtime resource caps are optional and set at the worker level, not per service. Set them for staging
  workloads and keep deployment access limited to trusted operators.

## Repository builds and monorepos

For `REPO` services, configure `dockerfilePath` and `buildContext` relative to the repository root. For
example, a monorepo can build the backend with `backend/Dockerfile` and context `backend`, and the frontend
with `frontend/Dockerfile` and context `frontend`. `frontend/Dockerfile` uses the `NEXT_PUBLIC_API_URL`
build argument; set it in that frontend service's build arguments because Next.js embeds `NEXT_PUBLIC_*`
values during `next build`.

Build arguments are distinct from environment variables injected into running containers. They are stored
as service configuration and passed to `docker build`; values are redacted from captured build output.
Build arguments can be retained in image metadata and must contain public, non-secret configuration only.
Names that suggest secrets (for example `*_TOKEN`, `*_PASSWORD`, or `*_KEY`) are rejected. Use encrypted
environment variables for runtime secrets.

The worker's `WORKER_CONCURRENCY` bounds the number of simultaneous builds and deployments per worker.
For a staging host, keep one worker and set concurrency to `1`; adding workers multiplies that limit.

## Isolated staging infrastructure

`infrastructure/docker-compose.staging.yml` provides a separate PostgreSQL database and persistent volume,
a private data network, a loopback-published control network, a dedicated proxy network, a standalone deployment worker, the staging API and
frontend, and Traefik. PostgreSQL is published only on a configurable localhost port for disposable
integration-test databases. The database also joins the staging proxy network because the current service
runner attaches deployed containers to one configured proxy network; consequently, only trusted staging
deployments should be allowed on that host.

The staging Compose file mounts the Docker socket only into the worker, binds API, frontend, PostgreSQL, and
Traefik ports to loopback, disables the Traefik dashboard, and defaults to one deployment at a time with CPU,
memory, and PID caps on deployed containers. The worker's socket remains host-root-equivalent. Use a dedicated
VM and do not expose the staging ingress beyond a VPN or an independently enforced allowlist. HTTPS/ACME
requires public DNS and reachable HTTP-01 challenge traffic; leave it disabled for localhost testing.

Create a local, ignored root `.env.staging` file containing freshly generated `STAGING_POSTGRES_USER`,
`STAGING_POSTGRES_PASSWORD`, `STAGING_DATABASE_URL`, `STAGING_JWT_SECRET`, and `STAGING_ENCRYPTION_KEY`.
Use a URL-safe database password and point the database URL at `postgres:5432/devforge_staging`.
`STAGING_DATABASE_URL` is used by both the API and worker. The default localhost ports are frontend `13000`,
API `15000`, PostgreSQL `15433`, and Traefik `18080`/`18443`; choose different free ports if needed.
Build-time `STAGING_PUBLIC_API_URL` must match the browser-reachable API URL (default
`http://localhost:15000`). Start the complete control plane from the repository root using the separate
Compose project:

```powershell
docker compose --project-name devforge-staging --env-file .env.staging -f infrastructure/docker-compose.staging.yml up -d --build
docker compose --project-name devforge-staging --env-file .env.staging -f infrastructure/docker-compose.staging.yml ps
```

Open the UI at `http://localhost:13000`; the API health endpoint is `http://localhost:15000/health`. The
standalone worker consumes the staging instance's own deployment queue and is the only DevForge service
with read/write socket access. Traefik listens at `http://localhost:18080` and `https://localhost:18443`;
deployed URLs omit the nonstandard host port, so use a local Host-header request against port 18080 when
validating dynamic routes without changing the existing port-80 service.

For integration tests, create a separate disposable database named `devforge_staging_test` in the staging
PostgreSQL instance, migrate it with `prisma migrate deploy`, and set `TEST_DATABASE_URL` to
`localhost:15433/devforge_staging_test`. Integration tests truncate tables in that database; never point
them at `devforge_staging`.

## Routing & domains (Traefik)

`backend/docker-compose.yml` runs Traefik v3 (`traefik:v3.1`) with the Docker provider
(`exposedByDefault=false`) watching the `devforge-proxy` network. When `PROXY_ENABLED=true`, the deploy
engine appends the args from `backend/src/services/routing.ts` to every `docker run` for a service that has
a `containerPort`: `--network devforge-proxy` plus Traefik labels.

- **Router/service name**: `df-<serviceSlug>-<envSlug>-<projectId8>`. It is the same for every deployment of
  a service in an environment, so during a rolling deploy Traefik load-balances across old and new
  containers until the old ones are removed.
- **Default host**: `<service>-<environment>-<project>.<PROXY_BASE_DOMAIN>`, slugified to `[a-z0-9-]`.
  If the first label would be longer than 63 chars it is truncated and gets a 6-char hash suffix.
- **Custom domain**: if `Service.domain` is set (and is a valid hostname), the rule becomes
  ``Host(`<default>`) || Host(`<domain>`)`` and the service URL prefers the custom domain.
  Invalid values are ignored.
- **Upstream port**: `loadbalancer.server.port=<containerPort>`.
- **Entrypoints**: `web` (:80) by default; with `PROXY_TLS=true`, `websecure` (:443) with `tls=true` and
  `tls.certresolver=$PROXY_CERT_RESOLVER` (default `letsencrypt`).

### Local development

Keep `PROXY_BASE_DOMAIN=localhost`. Browsers resolve `*.localhost` to 127.0.0.1, so
`http://web-development-myproject.localhost` reaches Traefik on port 80 with no DNS setup. (Tools such as
`curl` may need `--resolve` or a hosts entry on some systems.) The Traefik dashboard is at
`http://127.0.0.1:8080` and is bound to loopback only.

### Production

1. Point a wildcard DNS record (`*.apps.example.com`) at the host, plus any custom domains (A/CNAME).
2. Set `PROXY_ENABLED=true`, `PROXY_BASE_DOMAIN=apps.example.com`, `PROXY_TLS=true`, `ACME_EMAIL=<you>`.
3. Ports 80 and 443 must be reachable from the internet. The `letsencrypt` resolver uses the HTTP-01
   challenge on `web` and stores certificates in the `traefik_letsencrypt` volume (one certificate per host;
   for a wildcard certificate configure a DNS-01 resolver instead and set `PROXY_CERT_RESOLVER` to it).
4. Consider adding an HTTP->HTTPS redirect on the `web` entrypoint
   (`--entrypoints.web.http.redirections.entrypoint.to=websecure`) once TLS works.

### Docker socket access (security tradeoff)

The deployment worker (read-write) and Traefik (read-only) mount `/var/run/docker.sock`; the public API
does not. Access to the Docker socket is equivalent to root on the host: anyone who compromises the worker
can control the daemon. Even `:ro` does not restrict the Docker API, only the file mount. Use a dedicated
host/VM, keep staging ingress private, and consider a Docker API socket proxy with an allowlist.

The backend image runs as the non-root `node` user and has `git`, `docker-cli`, and `docker-cli-buildx` installed. To use the
worker socket, its group must be added to the container: set `DOCKER_GID` to the socket's group id
(`stat -c '%g' /var/run/docker.sock`, often `999` or the `docker` group on Linux). Compose passes it via
`group_add`. The default `0` (root group) works with Docker Desktop, where the socket is owned by `root:root`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROXY_ENABLED` | `false` | `true` adds Traefik network/labels to deployed containers |
| `PROXY_BASE_DOMAIN` | `localhost` | Base domain for default hosts |
| `PROXY_NETWORK` | `devforge-proxy` | Docker network shared with Traefik |
| `PROXY_TLS` | `false` | `true` uses `websecure` + ACME certificates and `https` URLs |
| `PROXY_CERT_RESOLVER` | `letsencrypt` | Traefik certificate resolver name |
| `ACME_EMAIL` | - | Let's Encrypt account email (compose, Traefik) |
| `DOCKER_GID` | `0` | Group id of the Docker socket, added to the worker container (compose) |
| `PUBLIC_API_URL` | `http://localhost:5000` | Public URL of the API |
| `DEPLOY_CONTAINER_MEMORY` | unset | Optional per-container memory limit |
| `DEPLOY_CONTAINER_CPUS` | unset | Optional per-container CPU limit |
| `DEPLOY_CONTAINER_PIDS_LIMIT` | unset | Optional per-container PID limit |
