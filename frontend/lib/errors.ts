import axios from "axios";

/** Machine-readable error codes returned by the API (see backend/API.md). */
export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RATE_LIMITED"
  | "INTERNAL"
  | "SERVICE_UNAVAILABLE";

export interface ApiErrorDetail {
  path: string;
  message: string;
}

export interface ApiErrorBody {
  error?: string;
  code?: ApiErrorCode | string;
  details?: ApiErrorDetail[];
  /** Legacy servers sometimes used `message` instead of `error`. */
  message?: string;
  [extra: string]: unknown;
}

function normalizePath(raw: unknown): string {
  const path = Array.isArray(raw) ? raw.map(String).join(".") : typeof raw === "string" ? raw : "";
  // Tolerate validators that prefix the request part ("body.name").
  return path.replace(/^(body|query|params)\./, "");
}

/** The parsed error body of a failed API request, or null if it isn't one. */
export function getApiError(err: unknown): ApiErrorBody | null {
  if (!axios.isAxiosError(err)) return null;
  const data = err.response?.data;
  return data && typeof data === "object" && !Array.isArray(data) ? (data as ApiErrorBody) : null;
}

export function getErrorCode(err: unknown): string | null {
  const code = getApiError(err)?.code;
  return typeof code === "string" ? code : null;
}

/** Validation details as a normalized list (empty when there are none). */
export function getErrorDetails(err: unknown): ApiErrorDetail[] {
  const details = getApiError(err)?.details;
  if (!Array.isArray(details)) return [];
  const out: ApiErrorDetail[] = [];
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const { path, message } = d as { path?: unknown; message?: unknown };
    if (typeof message !== "string" || !message) continue;
    out.push({ path: normalizePath(path), message });
  }
  return out;
}

/**
 * Human-readable message for any thrown value.
 * VALIDATION_ERROR with details -> "path: message" joined (first 3, then "+N more").
 */
export function getErrorMessage(err: unknown, fallback = "Something went wrong"): string {
  if (axios.isAxiosError(err)) {
    const body = getApiError(err);
    if (body?.code === "VALIDATION_ERROR") {
      const details = getErrorDetails(err);
      if (details.length) {
        const parts = details.slice(0, 3).map((d) => (d.path ? `${d.path}: ${d.message}` : d.message));
        const more = details.length > 3 ? ` (+${details.length - 3} more)` : "";
        return parts.join("; ") + more;
      }
    }
    if (body && typeof body.error === "string" && body.error) return body.error;
    if (body && typeof body.message === "string" && body.message) return body.message;
    if (!err.response) return "Unable to reach the server";
    return err.message || fallback;
  }
  if (err instanceof Error) return err.message;
  return fallback;
}

/**
 * Field-level messages for forms: `{ [path]: message }` from VALIDATION_ERROR details.
 * The first message per path wins. Pass `aliases` to map API paths onto form field names
 * (e.g. `{ githubOwner: "owner" }`). Returns {} for non-validation errors.
 */
export function getFieldErrors<K extends string = string>(
  err: unknown,
  aliases: Partial<Record<string, K>> = {},
): Partial<Record<K, string>> {
  if (getErrorCode(err) !== "VALIDATION_ERROR") return {};
  const out: Partial<Record<K, string>> = {};
  for (const { path, message } of getErrorDetails(err)) {
    if (!path) continue;
    const key = (aliases[path] ?? path) as K;
    if (out[key] === undefined) out[key] = message;
  }
  return out;
}

/**
 * Splits an error for a form: field-level messages for the given `fields`, plus a general
 * `message` (for a toast/banner) unless every validation detail landed on one of those fields.
 */
export function getFormErrors<K extends string>(
  err: unknown,
  fields: readonly K[],
  aliases: Partial<Record<string, K>> = {},
  fallback?: string,
): { fieldErrors: Partial<Record<K, string>>; message: string | null } {
  const all = getFieldErrors<string>(err, aliases);
  const fieldErrors: Partial<Record<K, string>> = {};
  let unmatched = getErrorDetails(err).some((d) => !d.path);
  for (const [key, msg] of Object.entries(all)) {
    if ((fields as readonly string[]).includes(key)) fieldErrors[key as K] = msg;
    else unmatched = true;
  }
  const fullyExplained = !unmatched && Object.keys(fieldErrors).length > 0;
  return { fieldErrors, message: fullyExplained ? null : getErrorMessage(err, fallback) };
}

/** 409 Conflict (by `code`, or by HTTP status for older backends that send no code). */
export function isConflict(err: unknown): boolean {
  return getErrorCode(err) === "CONFLICT" || (axios.isAxiosError(err) && err.response?.status === 409);
}
