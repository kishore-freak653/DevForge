// Helpers for reading fields off caught values (typed `unknown`) without changing what gets logged.

/** Reads `value?.[key]` from an arbitrary caught value; undefined for primitives/null. */
export function errorField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" && typeof value !== "function") return undefined;
  return (value as Record<string, unknown>)[key]; // indexing an arbitrary object by name
}

/** Same as the JS idiom `error?.message ?? error`. */
export function errorMessage(error: unknown): unknown {
  return errorField(error, "message") ?? error;
}

/** `error?.message ?? fallback` for messages that must be strings (a non-string message counts as absent). */
export function errorMessageOr(error: unknown, fallback: string): string {
  const message = errorField(error, "message");
  return typeof message === "string" ? message : fallback;
}
