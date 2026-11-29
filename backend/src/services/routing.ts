// Traefik v3 routing for deployed containers.
//
// The deploy engine appends getRoutingDockerArgs(...) to its `docker run` args.
// Router/service names are stable per service + environment (not per deployment),
// so during a rolling deploy old and new containers share the same router and
// Traefik load-balances across them until the old ones are removed.
//
// Configuration is read from process.env on every call:
//   PROXY_ENABLED        "true" to emit labels (default: disabled)
//   PROXY_BASE_DOMAIN    base domain for default hosts (default: "localhost")
//   PROXY_NETWORK        docker network Traefik watches (default: "devforge-proxy")
//   PROXY_TLS            "true" to use the websecure entrypoint + ACME
//   PROXY_CERT_RESOLVER  Traefik certresolver name (default: "letsencrypt")

import { createHash } from "node:crypto";

/** Fields of Project / Service / Environment that routing reads (rows or snapshots). */
export interface RoutingProject {
  id?: string | null;
  name?: string | null;
}

export interface RoutingService {
  name?: string | null;
  domain?: string | null;
  containerPort?: number | string | null;
}

export interface RoutingEnvironment {
  name?: string | null;
}

export interface RoutingContext {
  project?: RoutingProject | null;
  service?: RoutingService | null;
  environment?: RoutingEnvironment | null;
  /** Accepted for API symmetry; routing is per service+environment. */
  deployment?: unknown;
}

interface ProxyConfig {
  enabled: boolean;
  baseDomain: string;
  network: string;
  tls: boolean;
  certResolver: string;
}

const MAX_LABEL = 63;
const MAX_HOSTNAME = 253;
const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/;

function config(): ProxyConfig {
  const env = process.env;
  return {
    enabled: env.PROXY_ENABLED === "true",
    baseDomain: normalizeBaseDomain(env.PROXY_BASE_DOMAIN) || "localhost",
    network: (env.PROXY_NETWORK || "").trim() || "devforge-proxy",
    tls: env.PROXY_TLS === "true",
    certResolver: (env.PROXY_CERT_RESOLVER || "").trim() || "letsencrypt",
  };
}

function normalizeBaseDomain(value: unknown): string {
  if (typeof value !== "string") return "";
  const v = value.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  return HOSTNAME_RE.test(v) ? v : "";
}

function shortHash(value: unknown, length = 6): string {
  return createHash("sha1").update(String(value)).digest("hex").slice(0, length);
}

/**
 * Lowercase DNS-label-safe slug: [a-z0-9-], no leading/trailing dashes,
 * at most maxLength chars (truncated with a short hash suffix when too long).
 */
export function slugify(value: unknown, maxLength: number = MAX_LABEL): string {
  const raw = value === undefined || value === null ? "" : String(value);
  let slug = raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > maxLength) {
    const hash = shortHash(raw);
    const keep = Math.max(1, maxLength - hash.length - 1);
    slug = `${slug.slice(0, keep).replace(/-+$/g, "")}-${hash}`;
  }
  return slug;
}

function shortId(id: unknown): string {
  const clean = String(id ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return clean.slice(0, 8);
}

function nameOf(entity: { name?: string | null } | null | undefined, fallback: string): string {
  return slugify(entity && typeof entity === "object" ? entity.name : undefined) || fallback;
}

function validPort(port: unknown): number | null {
  const n = typeof port === "string" && port.trim() !== "" ? Number(port) : port;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Normalized custom domain from service.domain, or null if absent/invalid. */
export function getCustomDomain(service: RoutingService | null | undefined): string | null {
  const domain = service && typeof service === "object" ? service.domain : null;
  if (typeof domain !== "string") return null;
  const v = domain.trim().toLowerCase().replace(/\.+$/, "");
  return v && HOSTNAME_RE.test(v) ? v : null;
}

/**
 * Default hostname: `<service>-<env>-<project>.<PROXY_BASE_DOMAIN>`.
 * The first label is kept within 63 chars (truncated + short hash).
 */
export function getDefaultHost({ project, service, environment }: RoutingContext = {}): string {
  const { baseDomain } = config();
  const parts = [nameOf(service, "service"), nameOf(environment, "env"), nameOf(project, "project")];
  const joined = parts.join("-");
  let label = joined;
  if (label.length > MAX_LABEL) {
    const hash = shortHash(`${joined}|${project?.id ?? ""}`);
    label = `${joined.slice(0, MAX_LABEL - hash.length - 1).replace(/-+$/g, "")}-${hash}`;
  }
  let host = `${label}.${baseDomain}`;
  if (host.length > MAX_HOSTNAME) host = host.slice(0, MAX_HOSTNAME);
  return host;
}

/** Stable Traefik router/service name for a service in an environment. */
export function getRouterName({ project, service, environment }: RoutingContext = {}): string {
  const pid = shortId(project?.id) || shortHash(project?.name ?? "", 8);
  return `df-${nameOf(service, "service")}-${nameOf(environment, "env")}-${pid}`;
}

/** Hostnames routed to the service (default host first, then custom domain). */
export function getHosts(ctx: RoutingContext = {}): string[] {
  const hosts = [getDefaultHost(ctx)];
  const custom = getCustomDomain(ctx.service);
  if (custom && !hosts.includes(custom)) hosts.push(custom);
  return hosts;
}

/**
 * Extra `docker run` args that attach the container to the proxy network and
 * add Traefik labels. Returns [] when the proxy is disabled or the service has
 * no containerPort.
 */
export function getRoutingDockerArgs({ project, service, environment, deployment }: RoutingContext = {}): string[] {
  const cfg = config();
  const port = validPort(service?.containerPort);
  if (!cfg.enabled || !port) return [];

  const ctx = { project, service, environment };
  const name = getRouterName(ctx);
  const rule = getHosts(ctx).map((h) => `Host(\`${h}\`)`).join(" || ");
  const r = `traefik.http.routers.${name}`;

  const labels = [
    "traefik.enable=true",
    `traefik.docker.network=${cfg.network}`,
    `${r}.rule=${rule}`,
    `${r}.service=${name}`,
    `traefik.http.services.${name}.loadbalancer.server.port=${port}`,
  ];
  if (cfg.tls) {
    labels.push(`${r}.entrypoints=websecure`, `${r}.tls=true`, `${r}.tls.certresolver=${cfg.certResolver}`);
  } else {
    labels.push(`${r}.entrypoints=web`);
  }
  labels.push(`devforge.route=${name}`);
  void deployment; // accepted for API symmetry; routing is intentionally per service+env

  const args = ["--network", cfg.network];
  for (const label of labels) args.push("--label", label);
  return args;
}

/**
 * Public URL of the service (custom domain preferred), or null when the proxy
 * is disabled or the service has no containerPort.
 */
export function getServiceUrl({ project, service, environment }: RoutingContext = {}): string | null {
  const cfg = config();
  if (!cfg.enabled || !validPort(service?.containerPort)) return null;
  const host = getCustomDomain(service) || getDefaultHost({ project, service, environment });
  return `${cfg.tls ? "https" : "http"}://${host}`;
}

export default { getRoutingDockerArgs, getServiceUrl, getDefaultHost, getRouterName, getHosts, getCustomDomain, slugify };
