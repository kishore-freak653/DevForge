import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a GitHub X-Hub-Signature-256 header against the raw request body.
 * @param rawBody exact bytes GitHub sent
 * @param secret webhook secret (plaintext)
 * @param header e.g. "sha256=<hex>"
 */
export function verifySignature(rawBody: unknown, secret: unknown, header: unknown): boolean {
  if (!Buffer.isBuffer(rawBody) || typeof secret !== "string" || !secret) return false;
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;

  const received = Buffer.from(header.slice("sha256=".length), "utf8");
  const expected = Buffer.from(
    createHmac("sha256", secret).update(rawBody).digest("hex"),
    "utf8"
  );

  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}
