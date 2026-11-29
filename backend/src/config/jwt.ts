import { buildCookieOptions, parseDurationMs, parseTtlDays } from "../lib/sessions.js";

const jwtSecret = process.env.JWT_SECRET;

if (!jwtSecret) {
  throw new Error("JWT_SECRET is not configured");
}

export const jwtSigningKey = new TextEncoder().encode(jwtSecret);

/** Access token (JWT) lifetime. ACCESS_TOKEN_TTL accepts "900", "30s", "15m", "1h", "1d". Default 15m. */
export const accessTokenTtlMs = parseDurationMs(process.env.ACCESS_TOKEN_TTL, 15 * 60 * 1000);
/** Refresh token / session lifetime. REFRESH_TOKEN_TTL_DAYS, default 30. */
export const refreshTokenTtlMs = parseTtlDays(process.env.REFRESH_TOKEN_TTL_DAYS, 30) * 24 * 60 * 60 * 1000;

export const authCookieName = "access_token";
export const refreshCookieName = "refresh_token";

const cookieOptions = buildCookieOptions({
  production: process.env.NODE_ENV === "production",
  accessTtlMs: accessTokenTtlMs,
  refreshTtlMs: refreshTokenTtlMs,
});

/** access_token: httpOnly, lax, path "/". */
export const authCookieOptions = cookieOptions.access;
/** refresh_token: httpOnly, lax, path "/auth" so it's only sent to auth routes. */
export const refreshCookieOptions = cookieOptions.refresh;
