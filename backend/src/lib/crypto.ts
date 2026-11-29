import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

// AES-256-GCM with a key ring.
//   Current format: v2:<kid>:<iv b64>:<authTag b64>:<ciphertext b64>
//   Legacy format:  v1:<iv b64>:<authTag b64>:<ciphertext b64>   (read-only; legacy ENCRYPTION_KEY)
//
// Keys:
//   ENCRYPTION_KEYS="kid1:secret1,kid2:secret2"  first entry is the ACTIVE key used for encrypt()
//   ENCRYPTION_KEY="secret"                       legacy key, kid "legacy" (active only when ENCRYPTION_KEYS is unset)
const ALGORITHM = "aes-256-gcm";
const V1 = "v1";
const V2 = "v2";
const LEGACY_KID = "legacy";
const KID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface KeyRing {
  activeKid: string | null;
  keys: Map<string, Buffer>;
  legacyKey: Buffer | null;
}

/** A ring that getRing() has validated to have an active key. */
interface ActiveKeyRing extends KeyRing {
  activeKid: string;
}

interface ParsedPayload {
  version: typeof V1 | typeof V2;
  kid: string | null;
  iv: string;
  tag: string;
  data: string;
}

let cachedRing: ActiveKeyRing | null = null;
let cachedRingSource: string | null = null;

function deriveKey(secret: string): Buffer {
  // Derive a fixed 32-byte key from any secret length.
  return createHash("sha256").update(secret).digest();
}

/**
 * Parses ENCRYPTION_KEYS / ENCRYPTION_KEY into { activeKid, keys: Map<kid, Buffer>, legacyKey }.
 * Exported for tests and the re-encrypt script. Throws on malformed config.
 */
export function parseKeyRing(
  keysEnv: string | undefined = process.env.ENCRYPTION_KEYS,
  legacyEnv: string | undefined = process.env.ENCRYPTION_KEY,
): KeyRing {
  const keys = new Map<string, Buffer>();
  let activeKid: string | null = null;

  const entries = (keysEnv ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const idx = entry.indexOf(":");
    if (idx <= 0 || idx === entry.length - 1) {
      throw new Error("ENCRYPTION_KEYS entries must look like kid:secret");
    }
    const kid = entry.slice(0, idx).trim();
    const secret = entry.slice(idx + 1);
    if (!KID_RE.test(kid)) throw new Error(`Invalid encryption key id in ENCRYPTION_KEYS`);
    if (keys.has(kid)) throw new Error(`Duplicate encryption key id "${kid}" in ENCRYPTION_KEYS`);
    keys.set(kid, deriveKey(secret));
    activeKid ??= kid;
  }

  const legacyKey = legacyEnv ? deriveKey(legacyEnv) : null;
  if (legacyKey && !keys.has(LEGACY_KID)) keys.set(LEGACY_KID, legacyKey);
  activeKid ??= legacyKey ? LEGACY_KID : null;

  return { activeKid, keys, legacyKey };
}

function getRing(): ActiveKeyRing {
  const source = `${process.env.ENCRYPTION_KEYS ?? ""}\u0000${process.env.ENCRYPTION_KEY ?? ""}`;
  if (cachedRing && cachedRingSource === source) return cachedRing;
  const ring = parseKeyRing();
  if (!ring.activeKid) {
    throw new Error("ENCRYPTION_KEY is not configured (set ENCRYPTION_KEYS or ENCRYPTION_KEY)");
  }
  // activeKid was checked just above; TS does not narrow the property through the object type.
  const active = ring as ActiveKeyRing;
  cachedRing = active;
  cachedRingSource = source;
  return active;
}

/** Active key id that encrypt() currently uses. */
export function activeKeyId(): string {
  return getRing().activeKid;
}

function decryptWith(key: Buffer, ivB64: string, tagB64: string, dataB64: string): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

function parsePayload(payload: unknown): ParsedPayload | null {
  if (typeof payload !== "string") return null;
  const parts = payload.split(":");
  if (parts[0] === V1 && parts.length === 4) {
    return { version: V1, kid: null, iv: parts[1], tag: parts[2], data: parts[3] };
  }
  if (parts[0] === V2 && parts.length === 5 && KID_RE.test(parts[1])) {
    return { version: V2, kid: parts[1], iv: parts[2], tag: parts[3], data: parts[4] };
  }
  return null;
}

export function encrypt(plaintext: string): string {
  if (typeof plaintext !== "string") {
    throw new TypeError("encrypt expects a string");
  }
  const { activeKid, keys } = getRing();
  const iv = randomBytes(12);
  // parseKeyRing only ever picks activeKid from the keys it inserted into the map.
  const cipher = createCipheriv(ALGORITHM, keys.get(activeKid) as Buffer, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [V2, activeKid, iv.toString("base64"), authTag.toString("base64"), ciphertext.toString("base64")].join(":");
}

export function decrypt(payload: unknown): string {
  const parsed = parsePayload(payload);
  if (!parsed) {
    throw new Error("Invalid encrypted payload");
  }
  const ring = getRing();

  if (parsed.version === V2) {
    const key = parsed.kid === null ? undefined : ring.keys.get(parsed.kid);
    if (!key) throw new Error(`Unknown encryption key id "${parsed.kid}"`);
    return decryptWith(key, parsed.iv, parsed.tag, parsed.data);
  }

  // v1: written with the legacy ENCRYPTION_KEY. If that's gone (or was renamed into the ring), try each ring key;
  // GCM authentication guarantees a wrong key fails rather than returning garbage.
  const candidates = ring.legacyKey ? [ring.legacyKey] : [...ring.keys.values()];
  let lastError: unknown;
  for (const key of candidates) {
    try {
      return decryptWith(key, parsed.iv, parsed.tag, parsed.data);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Unable to decrypt payload");
}

export function isEncrypted(payload: unknown): boolean {
  return parsePayload(payload) !== null;
}

/**
 * True when a stored value should be rewritten with the active key: plaintext, legacy v1, or v2 under an old kid.
 * null/undefined (nothing stored) -> false.
 */
export function needsReencrypt(payload: unknown): boolean {
  if (payload === null || payload === undefined) return false;
  const parsed = parsePayload(payload);
  if (!parsed) return true;
  if (parsed.version === V1) return true;
  return parsed.kid !== getRing().activeKid;
}
