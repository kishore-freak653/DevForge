import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyContainers,
  parseDockerPsLine,
  parseDockerPsOutput,
  parseLabels,
} from "../src/services/reconciler.js";

const line = (overrides = {}) =>
  JSON.stringify({
    ID: "abc123",
    Names: "devforge-api-prod",
    State: "running",
    Status: "Up 2 hours",
    Labels: "devforge.deployment=dep-1,devforge.service=svc-1,devforge.environment=env-1,other=x=y",
    ...overrides,
  });

test("parseLabels handles strings, objects and empty values", () => {
  assert.deepEqual(parseLabels("a=1,b=2"), { a: "1", b: "2" });
  assert.deepEqual(parseLabels("k=v=w"), { k: "v=w" });
  assert.deepEqual(parseLabels({ a: "1" }), { a: "1" });
  assert.deepEqual(parseLabels(""), {});
  assert.deepEqual(parseLabels(undefined), {});
});

test("parseDockerPsLine reads id, state and devforge labels", () => {
  const container = parseDockerPsLine(line());
  assert.equal(container.id, "abc123");
  assert.equal(container.name, "devforge-api-prod");
  assert.equal(container.running, true);
  assert.equal(container.deploymentId, "dep-1");
  assert.equal(container.serviceId, "svc-1");
  assert.equal(container.environmentId, "env-1");
  assert.equal(container.labels.other, "x=y");
});

test("parseDockerPsLine marks exited containers as not running", () => {
  assert.equal(parseDockerPsLine(line({ State: "exited" })).running, false);
});

test("parseDockerPsLine rejects garbage", () => {
  assert.equal(parseDockerPsLine(""), null);
  assert.equal(parseDockerPsLine("not json"), null);
  assert.equal(parseDockerPsLine("{}"), null);
});

test("parseDockerPsOutput drops containers without the devforge.deployment label", () => {
  const out = [line(), "", line({ ID: "nolabel", Labels: "com.example=1" }), line({ ID: "def", Labels: "" })].join("\r\n");
  const containers = parseDockerPsOutput(out);
  assert.deepEqual(
    containers.map((c) => c.id),
    ["abc123"],
  );
});

const c = (id, deploymentId, running = true) => ({ id, deploymentId, running, name: id });

test("classifyContainers finds lost RUNNING deployments", () => {
  const containers = [c("c1", "dep-ok"), c("c2", "dep-exited", false)];
  const statuses = new Map([
    ["dep-ok", "RUNNING"],
    ["dep-exited", "RUNNING"],
    ["dep-none", "RUNNING"],
  ]);
  const { lost, orphans } = classifyContainers(containers, statuses);
  assert.deepEqual(lost.sort(), ["dep-exited", "dep-none"]);
  // The exited container of a lost deployment is an orphan once the deployment is failed.
  assert.deepEqual(orphans.map((o) => o.id), ["c2"]);
});

test("classifyContainers flags containers of unknown or terminal deployments as orphans", () => {
  const containers = [
    c("a", "dep-running"),
    c("b", "dep-unknown"),
    c("d", "dep-failed"),
    c("e", "dep-stopped", false),
    c("f", "dep-rolled"),
    c("g", "dep-deploying"),
  ];
  const statuses = {
    "dep-running": "RUNNING",
    "dep-failed": "FAILED",
    "dep-stopped": "STOPPED",
    "dep-rolled": "ROLLED_BACK",
    "dep-deploying": "DEPLOYING",
  };
  const { lost, orphans } = classifyContainers(containers, statuses);
  assert.deepEqual(lost, []);
  assert.deepEqual(orphans.map((o) => o.id).sort(), ["b", "d", "e", "f"]);
});

test("classifyContainers ignores containers without a deployment id", () => {
  const { orphans } = classifyContainers([{ id: "x", deploymentId: null, running: true }], new Map());
  assert.deepEqual(orphans, []);
});
