import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_JOB_STATES,
  DEPLOYMENT_QUEUE,
  HEARTBEAT_SECONDS,
  buildDeploymentJobOptions,
  buildQueueOptions,
  computeExpireInSeconds,
  deploymentLockKey,
  isActiveJobState,
  parsePositiveInt,
} from "../src/lib/queue.js";

test("queue name is stable", () => {
  assert.equal(DEPLOYMENT_QUEUE, "deployments");
});

test("computeExpireInSeconds adds a 10 minute grace to the build timeout", () => {
  assert.equal(computeExpireInSeconds(60_000), 60 + 600);
  assert.equal(computeExpireInSeconds("1500"), 2 + 600);
  // Default build timeout: 30 minutes.
  assert.equal(computeExpireInSeconds(undefined), 1800 + 600);
  assert.equal(computeExpireInSeconds("nonsense"), 1800 + 600);
  assert.equal(computeExpireInSeconds(-5), 1800 + 600);
});

test("buildDeploymentJobOptions never retries and keys the job by deployment id", () => {
  const options = buildDeploymentJobOptions("dep-1", { buildTimeoutMs: 120_000 });
  assert.deepEqual(options, {
    singletonKey: "dep-1",
    retryLimit: 0,
    expireInSeconds: 720,
    heartbeatSeconds: HEARTBEAT_SECONDS,
  });
  assert.ok(HEARTBEAT_SECONDS >= 10, "pg-boss requires heartbeatSeconds >= 10");
});

test("buildDeploymentJobOptions rejects a missing id", () => {
  assert.throws(() => buildDeploymentJobOptions(""));
  assert.throws(() => buildDeploymentJobOptions(undefined));
});

test("buildQueueOptions has no retries", () => {
  const options = buildQueueOptions({ buildTimeoutMs: 60_000 });
  assert.equal(options.retryLimit, 0);
  assert.equal(options.expireInSeconds, 660);
});

test("deploymentLockKey is per service+environment and deterministic", () => {
  assert.equal(deploymentLockKey("s1", "e1"), deploymentLockKey("s1", "e1"));
  assert.notEqual(deploymentLockKey("s1", "e1"), deploymentLockKey("s1", "e2"));
  assert.notEqual(deploymentLockKey("s1", "e1"), deploymentLockKey("e1", "s1"));
  assert.match(deploymentLockKey("s1", "e1"), /s1:e1$/);
  assert.throws(() => deploymentLockKey("s1", ""));
});

test("isActiveJobState covers created/retry/active only", () => {
  assert.deepEqual([...ACTIVE_JOB_STATES], ["created", "retry", "active"]);
  for (const state of ["created", "retry", "active"]) assert.equal(isActiveJobState(state), true);
  for (const state of ["completed", "failed", "cancelled", undefined]) assert.equal(isActiveJobState(state), false);
});

test("parsePositiveInt falls back on invalid values", () => {
  assert.equal(parsePositiveInt("4", 2), 4);
  assert.equal(parsePositiveInt(undefined, 2), 2);
  assert.equal(parsePositiveInt("0", 2), 2);
  assert.equal(parsePositiveInt("1.5", 2), 2);
  assert.equal(parsePositiveInt("abc", 30_000), 30_000);
});
