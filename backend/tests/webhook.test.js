import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySignature } from "../src/lib/webhookSignature.js";

const SECRET = "a".repeat(64);
const body = Buffer.from(JSON.stringify({ ref: "refs/heads/main", zen: "Keep it logically awesome." }));
const sign = (buf, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(buf).digest("hex")}`;

test("accepts a valid signature", () => {
  assert.equal(verifySignature(body, SECRET, sign(body)), true);
});

test("rejects a signature made with a different secret", () => {
  assert.equal(verifySignature(body, SECRET, sign(body, "other-secret")), false);
});

test("rejects a signature for a tampered body", () => {
  const tampered = Buffer.from(body.toString().replace("main", "evil"));
  assert.equal(verifySignature(tampered, SECRET, sign(body)), false);
});

test("rejects missing or malformed headers", () => {
  assert.equal(verifySignature(body, SECRET, undefined), false);
  assert.equal(verifySignature(body, SECRET, ""), false);
  assert.equal(verifySignature(body, SECRET, sign(body).replace("sha256=", "sha1=")), false);
  assert.equal(verifySignature(body, SECRET, sign(body).slice("sha256=".length)), false);
});

test("rejects wrong-length signatures without throwing", () => {
  const valid = sign(body);
  assert.equal(verifySignature(body, SECRET, valid.slice(0, -2)), false);
  assert.equal(verifySignature(body, SECRET, `${valid}00`), false);
  assert.equal(verifySignature(body, SECRET, "sha256="), false);
});

test("rejects when secret is missing or body is not a Buffer", () => {
  assert.equal(verifySignature(body, "", sign(body)), false);
  assert.equal(verifySignature(body, undefined, sign(body)), false);
  assert.equal(verifySignature(body.toString(), SECRET, sign(body)), false);
});
