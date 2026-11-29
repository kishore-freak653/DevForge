import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";

const LEGACY_SECRET = "test-encryption-key-for-unit-tests";
const ORIGINAL = { key: process.env.ENCRYPTION_KEY, keys: process.env.ENCRYPTION_KEYS };
let crypto;

function setEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Produces a value in the legacy v1 format exactly as the old implementation did. */
function legacyV1Encrypt(plaintext, secret) {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

before(async () => {
  crypto = await import("../src/lib/crypto.js");
});

beforeEach(() => {
  setEnv("ENCRYPTION_KEYS", undefined);
  setEnv("ENCRYPTION_KEY", LEGACY_SECRET);
});

after(() => {
  setEnv("ENCRYPTION_KEY", ORIGINAL.key);
  setEnv("ENCRYPTION_KEYS", ORIGINAL.keys);
});

test("encrypt/decrypt roundtrip (v2 format)", () => {
  const plaintext = "super-secret value ✓ with unicode";
  const encrypted = crypto.encrypt(plaintext);
  assert.notEqual(encrypted, plaintext);
  assert.ok(!encrypted.includes(plaintext));
  assert.match(encrypted, /^v2:legacy:[^:]+:[^:]+:[^:]+$/);
  assert.equal(crypto.decrypt(encrypted), plaintext);
});

test("v2 roundtrip with key ring uses the first (active) kid", () => {
  process.env.ENCRYPTION_KEYS = "k1:first-secret,k2:second-secret";
  const encrypted = crypto.encrypt("hello ring");
  assert.ok(encrypted.startsWith("v2:k1:"));
  assert.equal(crypto.decrypt(encrypted), "hello ring");
  assert.equal(crypto.activeKeyId(), "k1");
});

test("encrypting the same value twice yields different ciphertexts", () => {
  assert.notEqual(crypto.encrypt("same"), crypto.encrypt("same"));
});

test("tampered ciphertext throws", () => {
  const [prefix, kid, iv, tag, data] = crypto.encrypt("hello world").split(":");
  const buf = Buffer.from(data, "base64");
  buf[0] ^= 0xff;
  assert.throws(() => crypto.decrypt([prefix, kid, iv, tag, buf.toString("base64")].join(":")));
});

test("tampered auth tag throws", () => {
  const [prefix, kid, iv, tag, data] = crypto.encrypt("hello world").split(":");
  const buf = Buffer.from(tag, "base64");
  buf[0] ^= 0xff;
  assert.throws(() => crypto.decrypt([prefix, kid, iv, buf.toString("base64"), data].join(":")));
});

test("malformed payload throws", () => {
  assert.throws(() => crypto.decrypt("not-encrypted"), /Invalid encrypted payload/);
  assert.throws(() => crypto.decrypt(undefined), /Invalid encrypted payload/);
  assert.throws(() => crypto.decrypt("v2:k1:a:b"), /Invalid encrypted payload/);
});

test("decrypting with a different key throws", () => {
  const encrypted = crypto.encrypt("hello");
  process.env.ENCRYPTION_KEY = "a-different-key";
  assert.throws(() => crypto.decrypt(encrypted));
});

test("v1 backward compat: legacy values decrypt with ENCRYPTION_KEY", () => {
  const v1 = legacyV1Encrypt("old secret", LEGACY_SECRET);
  assert.equal(crypto.isEncrypted(v1), true);
  assert.equal(crypto.decrypt(v1), "old secret");
  // Still readable after a ring is introduced alongside the legacy key.
  process.env.ENCRYPTION_KEYS = "k1:new-secret";
  assert.equal(crypto.decrypt(v1), "old secret");
  assert.equal(crypto.needsReencrypt(v1), true);
});

test("v1 without ENCRYPTION_KEY: tries each ring key", () => {
  const v1 = legacyV1Encrypt("old secret", LEGACY_SECRET);
  delete process.env.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEYS = `k2:unrelated,k1:${LEGACY_SECRET}`;
  assert.equal(crypto.decrypt(v1), "old secret");
  process.env.ENCRYPTION_KEYS = "k2:unrelated";
  assert.throws(() => crypto.decrypt(v1));
});

test("ring rotation: old kid still decrypts and needs re-encrypt", () => {
  process.env.ENCRYPTION_KEYS = "kid1:secret-one";
  const encrypted = crypto.encrypt("rotate me");
  assert.equal(crypto.needsReencrypt(encrypted), false);

  process.env.ENCRYPTION_KEYS = "kid2:secret-two,kid1:secret-one";
  assert.equal(crypto.decrypt(encrypted), "rotate me");
  assert.equal(crypto.needsReencrypt(encrypted), true);

  const reencrypted = crypto.encrypt(crypto.decrypt(encrypted));
  assert.ok(reencrypted.startsWith("v2:kid2:"));
  assert.equal(crypto.needsReencrypt(reencrypted), false);
});

test("unknown kid throws", () => {
  process.env.ENCRYPTION_KEYS = "kid1:secret-one";
  const encrypted = crypto.encrypt("x");
  process.env.ENCRYPTION_KEYS = "kid2:secret-two";
  delete process.env.ENCRYPTION_KEY;
  assert.throws(() => crypto.decrypt(encrypted), /Unknown encryption key id "kid1"/);
});

test("needsReencrypt", () => {
  assert.equal(crypto.needsReencrypt("plain text"), true);
  assert.equal(crypto.needsReencrypt(crypto.encrypt("x")), false);
  assert.equal(crypto.needsReencrypt(null), false);
  assert.equal(crypto.needsReencrypt(undefined), false);
});

test("malformed ENCRYPTION_KEYS throws", () => {
  process.env.ENCRYPTION_KEYS = "no-colon-here";
  assert.throws(() => crypto.encrypt("x"), /kid:secret/);
  process.env.ENCRYPTION_KEYS = "a:1,a:2";
  assert.throws(() => crypto.encrypt("x"), /Duplicate/);
});

test("isEncrypted", () => {
  assert.equal(crypto.isEncrypted(crypto.encrypt("x")), true);
  assert.equal(crypto.isEncrypted(legacyV1Encrypt("x", LEGACY_SECRET)), true);
  assert.equal(crypto.isEncrypted("plain text"), false);
  assert.equal(crypto.isEncrypted("v1:only:three"), false);
  assert.equal(crypto.isEncrypted("v2:kid:only:four"), false);
  assert.equal(crypto.isEncrypted(null), false);
  assert.equal(crypto.isEncrypted(42), false);
});

test("encrypt rejects non-string input", () => {
  assert.throws(() => crypto.encrypt(123), TypeError);
});

test("missing ENCRYPTION_KEY and ENCRYPTION_KEYS throws", () => {
  const encrypted = crypto.encrypt("hello");
  delete process.env.ENCRYPTION_KEY;
  assert.throws(() => crypto.encrypt("hello"), /ENCRYPTION_KEY is not configured/);
  assert.throws(() => crypto.decrypt(encrypted), /ENCRYPTION_KEY is not configured/);
});
