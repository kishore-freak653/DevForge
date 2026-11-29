# Infrastructure

DevForge deploys services as Docker containers on the same host as the backend.

## Runtime model

- The backend's deployment engine (`backend/src/services/deployer.ts`) drives the local `docker` CLI
  (no shell, args passed directly). It needs the `docker` binary on PATH and access to the daemon.
- A deployment targets one service in one environment. It runs `docker pull <image>`, then starts
  `replicas` containers named `devforge-<service>-<environment>-<id>[-n]`, with `--restart unless-stopped`,
  the label `devforge.deployment=<deploymentId>`, and the environment's variables decrypted and passed as `-e`.
- If the service has a `containerPort`, it is published to a random host port (`-p <containerPort>`).
  Health checks call `http://localhost:<hostPort>/` and count any response below 500 as healthy, for up to 30s.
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
- Every worker container needs the Docker socket (same as the API, which still removes containers on stop).
- `WORKER_CONCURRENCY` (default 2), `WORKER_SHUTDOWN_TIMEOUT_MS` (30000), `RECONCILE_INTERVAL_MS` (60000).

## Limitations

- Single host and single backend process: live event streaming uses an in-process emitter, and deployments
  that are in progress when the backend restarts are marked FAILED the next time someone deploys that service.
- No image builds yet: the image must already exist in a registry or locally.
- Containers on the host are not reconciled with the database at startup.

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

Both the backend (read-write, to run containers) and Traefik (read-only, to watch labels) mount
`/var/run/docker.sock`. Access to the Docker socket is equivalent to root on the host: anyone who compromises
the backend can start privileged containers. Even `:ro` does not restrict the Docker API, only the file mount.
Mitigations: run DevForge on a dedicated host/VM, keep the Traefik dashboard on loopback, or put a
socket proxy (e.g. one that only allows the required API endpoints) in front of the daemon.

The backend image runs as the non-root `node` user and has `git` and `docker-cli` installed. To use the
socket, its group must be added to the container: set `DOCKER_GID` to the socket's group id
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
| `DOCKER_GID` | `0` | Group id of the Docker socket, added to the backend container (compose) |
| `PUBLIC_API_URL` | `http://localhost:5000` | Public URL of the API |
