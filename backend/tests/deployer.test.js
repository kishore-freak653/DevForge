import { test } from "node:test";
import assert from "node:assert/strict";
import { getContainerResourceArgs, getPublishedPortArgs } from "../src/services/deployer.js";

test("resource limits become validated Docker arguments", () => {
  assert.deepEqual(
    getContainerResourceArgs({ memory: "512m", cpus: "1.5", pidsLimit: "256" }),
    ["--memory", "512m", "--cpus", "1.5", "--pids-limit", "256"],
  );
  assert.throws(() => getContainerResourceArgs({ memory: "--privileged" }), /Invalid DEPLOY_CONTAINER_MEMORY/);
  assert.throws(() => getContainerResourceArgs({ cpus: "0" }), /Invalid DEPLOY_CONTAINER_CPUS/);
  assert.throws(() => getContainerResourceArgs({ pidsLimit: "0" }), /Invalid DEPLOY_CONTAINER_PIDS_LIMIT/);
});

test("proxy-routed containers are not also published on random host ports", () => {
  assert.deepEqual(getPublishedPortArgs(3000, true), []);
  assert.deepEqual(getPublishedPortArgs(5000, false), ["-p", "5000"]);
  assert.deepEqual(getPublishedPortArgs(null, false), []);
});
