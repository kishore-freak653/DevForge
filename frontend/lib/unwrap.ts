/**
 * Response unwrapping for the v2 API (backend/API.md): success bodies are `{ success, <key>: value }`.
 *
 * Each helper reads the documented key first, then any `legacy` keys (old backends, removed next
 * release), then a bare value (raw array / raw object with an `id`). Nothing else is guessed.
 *
 * TODO(next release): drop the `legacy` arguments and bare-value fallbacks once /api/project/* is gone.
 */

type Json = Record<string, unknown>;

function asRecord(data: unknown): Json | null {
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Json) : null;
}

function isRecord(v: unknown): v is Json {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** `data[key]` as an array, falling back to `legacy` keys, then to `data` itself if it is an array. */
export function unwrapList<T>(data: unknown, key: string, ...legacy: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  const obj = asRecord(data);
  if (!obj) return [];
  for (const k of [key, ...legacy]) {
    if (Array.isArray(obj[k])) return obj[k] as T[];
  }
  return [];
}

/** `data[key]` as an object, falling back to `legacy` keys, then to `data` itself if it has an `id`. */
export function unwrapOne<T>(data: unknown, key: string, ...legacy: string[]): T | null {
  const obj = asRecord(data);
  if (!obj) return null;
  for (const k of [key, ...legacy]) {
    if (isRecord(obj[k])) return obj[k] as T;
  }
  return "id" in obj ? (obj as T) : null;
}

/**
 * Like unwrapOne, but merges the nested object over the top-level body so sibling fields
 * (e.g. webhook POST's `manual`, `secret`, `instructions`) stay reachable.
 */
export function unwrapMerged(data: unknown, key: string, ...legacy: string[]): Json {
  const obj = asRecord(data);
  if (!obj) return {};
  for (const k of [key, ...legacy]) {
    const v = obj[k];
    if (isRecord(v)) return { ...obj, ...v };
  }
  return obj;
}

/** Pagination cursor of a list response (`nextCursor`), or null. */
export function unwrapCursor(data: unknown): string | null {
  const v = asRecord(data)?.nextCursor;
  return typeof v === "string" && v ? v : null;
}

/** DELETE result: `{ deleted: true }`; legacy bodies (`{ message }`, `{ success: true }`, empty 204) count as deleted. */
export function unwrapDeleted(data: unknown): boolean {
  const obj = asRecord(data);
  if (!obj) return true; // 204 / empty body: the request succeeded
  if (typeof obj.deleted === "boolean") return obj.deleted;
  return obj.success !== false;
}
