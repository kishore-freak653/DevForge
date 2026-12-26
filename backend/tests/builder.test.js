import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  buildAskpassScript,
  buildGitEnv,
  buildRepoUrl,
  GIT_TOKEN_ENV,
  buildArgArgs,
  buildImageTag,
  isSafeBuildArgName,
  isValidBranch,
  isValidOwner,
  isValidRepo,
  normalizeBuildArgs,
  normalizeRelativePath,
  resolveInside,
  slugify,
} from "../src/services/builder.js";

test("slugify produces docker-safe lowercase slugs", () => {
  assert.equal(slugify("My Cool App"), "my-cool-app");
  assert.equal(slugify("  --Hello__World!!  "), "hello-world");
  assert.equal(slugify("API.v2"), "api-v2");
  assert.equal(slugify(""), "x");
  assert.equal(slugify(null), "x");
  assert.equal(slugify("!!!"), "x");
  const long = slugify("a".repeat(39) + "-bbbb");
  assert.ok(long.length <= 40);
  assert.ok(!long.endsWith("-"));
  assert.match(slugify("Ünïcode Ñame"), /^[a-z0-9-]+$/);
});

test("normalizeRelativePath accepts safe relative paths", () => {
  assert.equal(normalizeRelativePath("Dockerfile"), "Dockerfile");
  assert.equal(normalizeRelativePath("."), ".");
  assert.equal(normalizeRelativePath("./"), ".");
  assert.equal(normalizeRelativePath("docker/Dockerfile.prod"), "docker/Dockerfile.prod");
  assert.equal(normalizeRelativePath("./apps/web/"), "apps/web");
  assert.equal(normalizeRelativePath("a/./b"), "a/b");
});

test("normalizeRelativePath rejects unsafe paths", () => {
  for (const bad of [
    "",
    "   ",
    "..",
    "../Dockerfile",
    "a/../../b",
    "a/../b",
    "/etc/passwd",
    "C:/Windows",
    "c:Dockerfile",
    "..\\Dockerfile",
    "a\\b",
    "~/x",
    "a\u0000b",
    "x".repeat(256),
    42,
    null,
    undefined,
  ]) {
    assert.equal(normalizeRelativePath(bad), null, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test("resolveInside keeps resolved paths inside the root", () => {
  const root = path.join(os.tmpdir(), "devforge-test-root");
  assert.equal(resolveInside(root, "."), path.resolve(root));
  assert.equal(resolveInside(root, "docker/Dockerfile"), path.resolve(root, "docker", "Dockerfile"));
  assert.throws(() => resolveInside(root, "../escape"), /Invalid/);
  assert.throws(() => resolveInside(root, "/abs"), /Invalid/);
});

test("GitHub identifier validators", () => {
  assert.ok(isValidOwner("octo-org"));
  assert.ok(!isValidOwner("-bad"));
  assert.ok(!isValidOwner("a/b"));
  assert.ok(isValidRepo("my.repo_name-1"));
  assert.ok(!isValidRepo(".."));
  assert.ok(!isValidRepo("a b"));
  assert.ok(isValidBranch("feature/x-1.2"));
  assert.ok(!isValidBranch("--upload-pack=evil"));
  assert.ok(!isValidBranch("a..b"));
  assert.ok(!isValidBranch("a b"));
});

test("buildImageTag uses sha12 or deployment id prefix", () => {
  const project = { name: "My Project" };
  const service = { name: "Web API" };
  const deployment = { id: "1234abcd-5678-90ef-aaaa-bbbbccccdddd" };
  assert.equal(
    buildImageTag({ project, service, deployment, commitSha: "ABCDEF0123456789abcdef0123456789abcdef01" }),
    "devforge/my-project-web-api:abcdef012345",
  );
  assert.equal(buildImageTag({ project, service, deployment, commitSha: null }), "devforge/my-project-web-api:1234abcd");
});

test("build args allow public values and reject secret-like names or unsafe values", () => {
  assert.deepEqual(normalizeBuildArgs({ NEXT_PUBLIC_API_URL: "https://api.example.test" }), {
    NEXT_PUBLIC_API_URL: "https://api.example.test",
  });
  assert.deepEqual(buildArgArgs({ NODE_ENV: "production" }), ["--build-arg", "NODE_ENV=production"]);
  assert.equal(isSafeBuildArgName("NEXT_PUBLIC_API_URL"), true);
  assert.equal(isSafeBuildArgName("GITHUB_TOKEN"), false);
  assert.throws(() => normalizeBuildArgs({ DATABASE_PASSWORD: "placeholder" }), /must not identify secrets/);
  assert.throws(() => normalizeBuildArgs({ PUBLIC_VALUE: "line\nbreak" }), /Invalid Docker build argument/);
});

test("buildAskpassScript reads the token from env and never embeds it", () => {
  const win = buildAskpassScript("win32");
  assert.equal(win.fileName, "askpass.cmd");
  assert.equal(win.contents, `@echo %${GIT_TOKEN_ENV}%\r\n`);
  const posix = buildAskpassScript("linux");
  assert.equal(posix.fileName, "askpass.sh");
  assert.equal(posix.mode, 0o700);
  assert.equal(posix.contents, `#!/bin/sh\nprintf '%s\\n' "$${GIT_TOKEN_ENV}"\n`);
  assert.equal(GIT_TOKEN_ENV, "DEVFORGE_GIT_TOKEN");
});

test("buildRepoUrl and buildGitEnv keep the token out of URLs/args", () => {
  assert.equal(buildRepoUrl("octo", "app"), "https://github.com/octo/app.git");
  assert.equal(buildRepoUrl("octo", "app", { withUsername: true }), "https://x-access-token@github.com/octo/app.git");

  const authed = buildGitEnv({ askpassPath: "/tmp/x/askpass.sh", token: "ghs_tok" });
  assert.equal(authed.GIT_ASKPASS, "/tmp/x/askpass.sh");
  assert.equal(authed.DEVFORGE_GIT_TOKEN, "ghs_tok");
  assert.equal(authed.GIT_TERMINAL_PROMPT, "0");

  const anon = buildGitEnv();
  assert.equal(anon.GIT_ASKPASS, "");
  assert.equal(anon.DEVFORGE_GIT_TOKEN, undefined);
  assert.equal(anon.GIT_TERMINAL_PROMPT, "0");
});
