import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatEnvFile, withTempSecretFile } from "../src/lib/secretFiles.js";

test("withTempSecretFile exposes the file inside fn and removes it afterwards", async () => {
  let seenPath;
  const result = await withTempSecretFile("s3cret-contents", async (filePath) => {
    seenPath = filePath;
    assert.equal(readFileSync(filePath, "utf8"), "s3cret-contents");
    assert.ok(path.resolve(filePath).startsWith(path.resolve(os.tmpdir())));
    if (process.platform !== "win32") {
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(filePath)).mode & 0o777, 0o700);
    }
    return 42;
  });
  assert.equal(result, 42);
  assert.ok(!existsSync(seenPath));
  assert.ok(!existsSync(path.dirname(seenPath)));
});

test("withTempSecretFile removes the file when fn throws", async () => {
  let seenPath;
  await assert.rejects(
    withTempSecretFile("x", (filePath) => {
      seenPath = filePath;
      assert.ok(existsSync(filePath));
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.ok(seenPath);
  assert.ok(!existsSync(path.dirname(seenPath)));
});

test("withTempSecretFile uses unique dirs and honours fileName", async () => {
  const paths = await Promise.all([1, 2, 3].map(() => withTempSecretFile("x", (p) => p, { fileName: "askpass.cmd" })));
  assert.equal(new Set(paths.map((p) => path.dirname(p))).size, 3);
  for (const p of paths) assert.equal(path.basename(p), "askpass.cmd");
  await assert.rejects(withTempSecretFile("x", () => {}, { fileName: "../evil" }), /invalid fileName/);
});

test("formatEnvFile renders KEY=VALUE lines", () => {
  assert.equal(
    formatEnvFile([
      { key: "FOO", value: "bar" },
      { key: "_X1", value: "a=b c \"quoted\" 'q' $HOME #nc" },
      { key: "EMPTY", value: "" },
    ]),
    "FOO=bar\n_X1=a=b c \"quoted\" 'q' $HOME #nc\nEMPTY=\n",
  );
  assert.equal(formatEnvFile([]), "");
});

test("formatEnvFile rejects multi-line / NUL values naming only the key", () => {
  for (const value of ["line1\nline2-SECRETVALUE", "a\rSECRETVALUE", "a\0SECRETVALUE"]) {
    assert.throws(
      () => formatEnvFile([{ key: "DB_PASSWORD", value }]),
      (error) => {
        assert.match(error.message, /DB_PASSWORD/);
        assert.ok(!error.message.includes("SECRETVALUE"));
        return true;
      },
    );
  }
});

test("formatEnvFile rejects invalid keys", () => {
  for (const key of ["1ABC", "A-B", "A B", "", "A=B", "#X", null]) {
    assert.throws(() => formatEnvFile([{ key, value: "v" }]), /Invalid environment variable name/);
  }
});
