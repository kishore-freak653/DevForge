import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET ??= "test";
process.env.ENCRYPTION_KEY ??= "test";

const {
  buildEventPayload,
  parseEventPayload,
  reviveEvent,
  createDispatcher,
  createSeenSet,
  MAX_INLINE_PAYLOAD_BYTES,
  EVENTS_CHANNEL,
  CONTROL_CHANNEL,
} = await import("../src/services/deploymentEvents.js");
const { isValidChannel, assertChannel, backoffDelay } = await import("../src/lib/pgListener.js");

const makeEvent = (overrides = {}) => ({
  id: "evt-1",
  deploymentId: "dep-1",
  type: "LOG",
  message: "hello",
  metadata: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  ...overrides,
});

test("small events are inlined in the NOTIFY payload", () => {
  const event = makeEvent();
  const payload = JSON.parse(buildEventPayload("dep-1", event));
  assert.equal(payload.deploymentId, "dep-1");
  assert.equal(payload.event.id, "evt-1");
  assert.equal(payload.eventId, undefined);
});

test("oversized events fall back to id-only payload", () => {
  const event = makeEvent({ metadata: { blob: "x".repeat(MAX_INLINE_PAYLOAD_BYTES) } });
  const raw = buildEventPayload("dep-1", event);
  assert.ok(Buffer.byteLength(raw) < 8000);
  assert.deepEqual(JSON.parse(raw), { deploymentId: "dep-1", eventId: "evt-1" });
});

test("payload size is measured in bytes, not characters", () => {
  // 3000 three-byte chars = ~9000 bytes but only 3000 chars.
  const event = makeEvent({ message: "€".repeat(3000) });
  assert.deepEqual(JSON.parse(buildEventPayload("dep-1", event)), { deploymentId: "dep-1", eventId: "evt-1" });
});

test("parseEventPayload revives inline events and validates shape", () => {
  const raw = JSON.parse(buildEventPayload("dep-1", makeEvent()));
  const parsed = parseEventPayload(raw);
  assert.equal(parsed.deploymentId, "dep-1");
  assert.ok(parsed.event.createdAt instanceof Date);
  assert.equal(parsed.event.createdAt.toISOString(), "2026-01-01T00:00:00.000Z");

  assert.deepEqual(parseEventPayload({ deploymentId: "dep-1", eventId: "e" }), { deploymentId: "dep-1", eventId: "e" });
  assert.equal(parseEventPayload(null), null);
  assert.equal(parseEventPayload({ eventId: "e" }), null);
  assert.equal(parseEventPayload({ deploymentId: "dep-1" }), null);
  assert.equal(reviveEvent({ id: "x", createdAt: "garbage" }).createdAt, "garbage");
});

test("channel validation", () => {
  assert.ok(isValidChannel(EVENTS_CHANNEL));
  assert.ok(isValidChannel(CONTROL_CHANNEL));
  assert.ok(isValidChannel("_a"));
  assert.ok(isValidChannel("a".repeat(63)));
  assert.ok(!isValidChannel("a".repeat(64)));
  assert.ok(!isValidChannel(""));
  assert.ok(!isValidChannel("1abc"));
  assert.ok(!isValidChannel("Upper"));
  assert.ok(!isValidChannel("a-b"));
  assert.ok(!isValidChannel('x"; DROP TABLE users; --'));
  assert.ok(!isValidChannel(null));
  assert.throws(() => assertChannel("bad channel"));
  assert.equal(assertChannel("ok_1"), "ok_1");
});

test("backoff grows from 1s and caps at 30s", () => {
  assert.equal(backoffDelay(0), 1000);
  assert.equal(backoffDelay(1), 2000);
  assert.equal(backoffDelay(4), 16000);
  assert.equal(backoffDelay(5), 30000);
  assert.equal(backoffDelay(50), 30000);
});

test("dispatcher routes by deploymentId and supports unsubscribe", () => {
  const d = createDispatcher();
  const a = [];
  const b = [];
  const unA = d.subscribe("dep-a", (e) => a.push(e.id));
  d.subscribe("dep-b", (e) => b.push(e.id));

  d.dispatch("dep-a", makeEvent({ id: "1" }));
  d.dispatch("dep-b", makeEvent({ id: "2" }));
  assert.deepEqual(a, ["1"]);
  assert.deepEqual(b, ["2"]);

  unA();
  unA(); // idempotent
  assert.equal(d.hasListeners("dep-a"), false);
  d.dispatch("dep-a", makeEvent({ id: "3" }));
  assert.deepEqual(a, ["1"]);
  assert.equal(d.size, 1);
});

test("dispatcher dedupes by event id (local + NOTIFY delivery)", () => {
  const d = createDispatcher();
  const got = [];
  d.subscribe("dep-1", (e) => got.push(e.id));
  assert.equal(d.dispatch("dep-1", makeEvent({ id: "x" })), true);
  assert.equal(d.dispatch("dep-1", makeEvent({ id: "x" })), false);
  assert.ok(d.hasSeen("x"));
  assert.deepEqual(got, ["x"]);
});

test("dispatcher isolates listener errors", () => {
  const d = createDispatcher();
  const got = [];
  const originalError = console.error;
  console.error = () => {};
  try {
    d.subscribe("dep-1", () => {
      throw new Error("boom");
    });
    d.subscribe("dep-1", (e) => got.push(e.id));
    d.dispatch("dep-1", makeEvent({ id: "y" }));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(got, ["y"]);
});

test("seen set evicts oldest beyond limit", () => {
  const s = createSeenSet(2);
  s.add("a");
  s.add("b");
  s.add("c");
  assert.equal(s.size, 2);
  assert.equal(s.has("a"), false);
  assert.equal(s.has("c"), true);
});

test("publishControl/onControl deliver in-process once without a database", async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { publishControl, onControl } = await import("../src/services/deploymentEvents.js");
    const got = [];
    const off = onControl((m) => got.push(m));
    const sent = await publishControl({ type: "deployment.stop", deploymentId: "dep-1" });
    assert.equal(sent, false); // no cross-process transport available
    assert.deepEqual(got, [{ type: "deployment.stop", deploymentId: "dep-1" }]);
    off();
    await publishControl({ type: "deployment.stop", deploymentId: "dep-2" });
    assert.equal(got.length, 1);
    await assert.rejects(() => publishControl("nope"), TypeError);
  } finally {
    console.warn = originalWarn;
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});
