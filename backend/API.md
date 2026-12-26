# DevForge API (v2 conventions)

Base URL: `http://localhost:5000`. Auth: httpOnly cookies (`access_token`, `refresh_token`), see `/auth/*`.
Unsafe methods need a JSON body (`Content-Type: application/json`) and an allowed `Origin` (CSRF check).

## Conventions

**Success** responses are JSON objects keyed by resource name, plus `success: true`:

```json
{ "success": true, "project": { ... } }
{ "success": true, "projects": [ ... ] }
{ "success": true, "deleted": true }          // DELETE
```

List endpoints that paginate add `nextCursor` (string or null).

**Errors** keep the `error` string (existing clients read it) and add a machine-readable `code`:

```json
{ "error": "Project not found", "code": "NOT_FOUND" }
{ "error": "Invalid request body", "code": "VALIDATION_ERROR",
  "details": [ { "path": "name", "message": "Required" } ] }
```

Codes: `VALIDATION_ERROR` (400), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404),
`CONFLICT` (409), `UNSUPPORTED_MEDIA_TYPE` (415), `RATE_LIMITED` (429), `INTERNAL` (500),
`SERVICE_UNAVAILABLE` (503). Extra fields are allowed (e.g. `activeDeploymentId` on a deploy 409).

Updates use `PATCH` (partial). `PUT` is accepted as an alias with the same partial semantics.

## Routes

| Method | Path | Response key |
|---|---|---|
| POST | `/api/projects` | `project` (201) |
| GET | `/api/projects` | `projects` |
| GET | `/api/projects/:projectId` | `project` |
| PATCH | `/api/projects/:projectId` | `project` |
| DELETE | `/api/projects/:projectId` | `deleted` |
| GET, POST | `/api/projects/:projectId/environments` | `environments` / `environment` |
| GET, PATCH, DELETE | `/api/projects/:projectId/environments/:environmentId` | `environment` / `deleted` |
| GET, POST | `/api/projects/:projectId/environments/:environmentId/variables` | `variables` / `variable` |
| PATCH, DELETE | `/api/projects/:projectId/environments/:environmentId/variables/:variableId` | `variable` / `deleted` |
| GET, POST | `/api/projects/:projectId/services` | `services` / `service` |
| GET, PATCH, DELETE | `/api/projects/:projectId/services/:serviceId` | `service` / `deleted` |
| GET, POST | `/api/projects/:projectId/services/:serviceId/dependencies` | `dependencies` / `dependency` |
| DELETE | `/api/projects/:projectId/services/:serviceId/dependencies/:dependsOnServiceId` | `deleted` |
| GET, POST | `/api/projects/:projectId/deployments` | `deployments` / `deployment` (202) |
| GET | `/api/projects/:projectId/deployments/:deploymentId` | `deployment` (with `events`) |
| GET | `/api/projects/:projectId/deployments/:deploymentId/events?after=ISO` | `events`, `status` |
| GET | `/api/projects/:projectId/deployments/:deploymentId/stream` | SSE |
| POST | `/api/projects/:projectId/deployments/:deploymentId/rollback` | `deployment` (202) |
| POST | `/api/projects/:projectId/deployments/:deploymentId/stop` | `deployment` |
| GET, POST, DELETE | `/api/projects/:projectId/webhook` | `webhook` (status object) |
| GET | `/api/projects/:projectId/audit-logs` | `auditLogs`, `nextCursor` |
| GET | `/api/audit-logs` | `auditLogs`, `nextCursor` |
| * | `/api/github/*` | unchanged |
| * | `/auth/*` | unchanged |
| POST | `/webhooks/github/:projectId` | unchanged (public, HMAC-verified) |

Webhook POST (enable) response: `{ success, webhook: { autoDeploy, hasWebhook, githubWebhookId, payloadUrl }, manual?, secret?, instructions? }`.
Webhook GET/DELETE response: `{ success, webhook: { ... } }`.

## Repository service build configuration

`REPO` services accept `dockerfilePath`, `buildContext`, and `buildArgs` in the service create/update body.
Paths are repository-relative. `buildArgs` is an object of Docker build-argument names to string values,
for example `{ "NEXT_PUBLIC_API_URL": "https://api.staging.example" }`. It is independent of the encrypted
environment variables injected into the running container. Build arguments may be recorded in image
metadata, so secret-like names are rejected and values must be public, non-secret configuration. Use
environment variables for runtime secrets. The builder redacts configured argument values from captured
Docker build output.

## Legacy aliases (deprecated, removed in the next release)

Everything under `/api/project/...` (singular) still works and returns the **new** shapes.
The old project CRUD paths also keep their old response keys alongside the new ones:

| Legacy path | Same as | Extra legacy key |
|---|---|---|
| POST `/api/project/create-projects` | POST `/api/projects` | `createProject` |
| GET `/api/project/get-projects` | GET `/api/projects` | `Projects` |
| GET `/api/project/get-project/:projectId` | GET `/api/projects/:projectId` | `searchProject` |
| PUT `/api/project/update-project/:projectId` | PATCH `/api/projects/:projectId` | — |
| DELETE `/api/project/delete-project/:projectId` | DELETE `/api/projects/:projectId` | `message` |

Legacy responses set the header `Deprecation: true`.
