import type { RequestHandler } from "express";
import helmet from "helmet";

/**
 * HTTP security headers for a JSON API.
 *
 * The API only ever returns JSON (and plain redirects for the GitHub
 * /connect and /callback flow), so the CSP can be maximally strict:
 * nothing may be loaded, and nothing may frame us.
 *
 * HSTS is only emitted in production (behind TLS-terminating Traefik);
 * sending it from http://localhost would be ignored at best and sticky at worst.
 */
export function securityHeaders({ production = process.env.NODE_ENV === "production" }: { production?: boolean } = {}): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: "same-site" },
    referrerPolicy: { policy: "no-referrer" },
    // Legacy counterpart of frame-ancestors 'none'.
    xFrameOptions: { action: "deny" },
    strictTransportSecurity: production
      ? { maxAge: 31536000, includeSubDomains: true }
      : false,
    // helmet removes X-Powered-By by default (xPoweredBy: true); app.js also
    // calls app.disable("x-powered-by") so Express never sets it in the first place.
  });
}

/**
 * Parse TRUST_PROXY into a value for app.set("trust proxy", ...).
 *
 * - unset / "" / "false" / "0"  -> false (default: trust nobody; req.ip is the socket peer)
 * - a positive integer N        -> N (trust the N closest hops, e.g. 1 for a single Traefik)
 * - "true"                      -> true (trust every hop; only if the app is unreachable except via the proxy)
 * - anything else               -> passed through as-is (Express accepts "loopback", CIDR lists, etc.)
 *
 * This matters behind Traefik: without it req.ip is Traefik's IP (breaking per-IP
 * rate limiting) and req.secure / req.protocol ignore X-Forwarded-Proto.
 */
export function parseTrustProxy(raw: unknown = process.env.TRUST_PROXY): boolean | number | string {
  if (raw === undefined) return false;
  const value = String(raw).trim();
  if (value === "" || value.toLowerCase() === "false" || value === "0") return false;
  if (value.toLowerCase() === "true") return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}
