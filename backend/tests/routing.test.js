import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  getRoutingDockerArgs,
  getServiceUrl,
  getDefaultHost,
  getRouterName,
  slugify,
} from "../src/services/routing.js";

const KEYS = ["PROXY_ENABLED", "PROXY_BASE_DOMAIN", "PROXY_NETWORK", "PROXY_TLS", "PROXY_CERT_RESOLVER"];
const ORIGINAL = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
});

after(() => {
  for (const k of KEYS) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
});

const project = { id: "3f2a9c1e-1111-2222-3333-444455556666", name: "My Shop" };
const environment = { name: "Production" };
const service = { name: "Web API", containerPort: 3000, domain: null };
const deployment = { id: "dep12345-aaaa" };

function labels(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--label") out.push(args[i + 1]);
  return out;
}

test("disabled proxy returns no args and no URL", () => {
  assert.deepEqual(getRoutingDockerArgs({ project, service, environment, deployment }), []);
  assert.equal(getServiceUrl({ project, service, environment }), null);
  process.env.PROXY_ENABLED = "1";
  assert.deepEqual(getRoutingDockerArgs({ project, service, environment, deployment }), []);
});

test("no containerPort returns no args and no URL", () => {
  process.env.PROXY_ENABLED = "true";
  const s = { name: "worker", containerPort: null };
  assert.deepEqual(getRoutingDockerArgs({ project, service: s, environment, deployment }), []);
  assert.equal(getServiceUrl({ project, service: s, environment }), null);
  assert.deepEqual(getRoutingDockerArgs({}), []);
  assert.deepEqual(getRoutingDockerArgs(), []);
});

test("enabled proxy emits network and Traefik labels (HTTP)", () => {
  process.env.PROXY_ENABLED = "true";
  const args = getRoutingDockerArgs({ project, service, environment, deployment });
  assert.deepEqual(args.slice(0, 2), ["--network", "devforge-proxy"]);
  const name = "df-web-api-production-3f2a9c1e";
  assert.equal(getRouterName({ project, service, environment }), name);
  const l = labels(args);
  assert.ok(l.includes("traefik.enable=true"));
  assert.ok(l.includes("traefik.docker.network=devforge-proxy"));
  assert.ok(l.includes(`traefik.http.routers.${name}.rule=Host(\`web-api-production-my-shop.localhost\`)`));
  assert.ok(l.includes(`traefik.http.routers.${name}.entrypoints=web`));
  assert.ok(l.includes(`traefik.http.services.${name}.loadbalancer.server.port=3000`));
  assert.ok(!l.some((x) => x.includes(".tls")));
  // every label is its own "--label", "k=v" pair
  for (let i = 2; i < args.length; i += 2) assert.equal(args[i], "--label");
});

test("router name is stable across deployments", () => {
  process.env.PROXY_ENABLED = "true";
  const a = getRoutingDockerArgs({ project, service, environment, deployment: { id: "aaaa1111" } });
  const b = getRoutingDockerArgs({ project, service, environment, deployment: { id: "bbbb2222" } });
  assert.deepEqual(a, b);
});

test("custom network and base domain", () => {
  process.env.PROXY_ENABLED = "true";
  process.env.PROXY_NETWORK = "edge";
  process.env.PROXY_BASE_DOMAIN = "apps.example.com";
  const args = getRoutingDockerArgs({ project, service, environment, deployment });
  assert.deepEqual(args.slice(0, 2), ["--network", "edge"]);
  assert.equal(getDefaultHost({ project, service, environment }), "web-api-production-my-shop.apps.example.com");
});

test("custom domain is added to the rule and preferred in the URL", () => {
  process.env.PROXY_ENABLED = "true";
  const s = { ...service, domain: "Shop.Example.com" };
  const rule = labels(getRoutingDockerArgs({ project, service: s, environment, deployment })).find((x) =>
    x.includes(".rule="),
  );
  assert.ok(rule.endsWith("=Host(`web-api-production-my-shop.localhost`) || Host(`shop.example.com`)"));
  assert.equal(getServiceUrl({ project, service: s, environment }), "http://shop.example.com");
});

test("invalid custom domain is ignored (no rule injection)", () => {
  process.env.PROXY_ENABLED = "true";
  const s = { ...service, domain: "evil.com`) || Host(`x" };
  const rule = labels(getRoutingDockerArgs({ project, service: s, environment, deployment })).find((x) =>
    x.includes(".rule="),
  );
  assert.ok(!rule.includes("evil"));
  assert.equal(getServiceUrl({ project, service: s, environment }), "http://web-api-production-my-shop.localhost");
});

test("TLS labels and https URL", () => {
  process.env.PROXY_ENABLED = "true";
  process.env.PROXY_TLS = "true";
  const name = getRouterName({ project, service, environment });
  let l = labels(getRoutingDockerArgs({ project, service, environment, deployment }));
  assert.ok(l.includes(`traefik.http.routers.${name}.entrypoints=websecure`));
  assert.ok(l.includes(`traefik.http.routers.${name}.tls=true`));
  assert.ok(l.includes(`traefik.http.routers.${name}.tls.certresolver=letsencrypt`));
  assert.ok(!l.includes(`traefik.http.routers.${name}.entrypoints=web`));
  process.env.PROXY_CERT_RESOLVER = "myresolver";
  l = labels(getRoutingDockerArgs({ project, service, environment, deployment }));
  assert.ok(l.includes(`traefik.http.routers.${name}.tls.certresolver=myresolver`));
  assert.equal(getServiceUrl({ project, service, environment }), "https://web-api-production-my-shop.localhost");
});

test("slugify normalizes and truncates with a hash", () => {
  assert.equal(slugify("  Hello, World!  "), "hello-world");
  assert.equal(slugify("Café_Ünïcode"), "cafe-unicode");
  assert.equal(slugify(undefined), "");
  const long = "a".repeat(100);
  const s = slugify(long);
  assert.ok(s.length <= 63);
  assert.match(s, /^a+-[0-9a-f]{6}$/);
  assert.notEqual(slugify("a".repeat(100)), slugify("a".repeat(101)));
});

test("default host first label stays within 63 chars", () => {
  const p = { id: "abc", name: "x".repeat(50) };
  const s = { name: "y".repeat(50), containerPort: 80 };
  const e = { name: "z".repeat(50) };
  const host = getDefaultHost({ project: p, service: s, environment: e });
  const [label, ...rest] = host.split(".");
  assert.ok(label.length <= 63, `label too long: ${label.length}`);
  assert.match(label, /^[a-z0-9-]+$/);
  assert.ok(!label.endsWith("-"));
  assert.equal(rest.join("."), "localhost");
});

test("missing optional fields do not throw", () => {
  process.env.PROXY_ENABLED = "true";
  const args = getRoutingDockerArgs({ service: { containerPort: 8080 } });
  assert.ok(args.length > 0);
  assert.equal(getServiceUrl({ service: { containerPort: 8080 } }), "http://service-env-project.localhost");
  assert.match(getRouterName({}), /^df-service-env-[0-9a-f]{8}$/);
});
