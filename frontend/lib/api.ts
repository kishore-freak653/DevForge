import axios, { type AxiosRequestConfig } from "axios";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000").replace(/\/+$/, "");

export const api = axios.create({
  baseURL: API_URL,
  withCredentials: true,
  headers: { "Content-Type": "application/json" },
});

const PUBLIC_PATHS = ["/", "/login", "/register"];

// Auth endpoints whose 401 means "bad credentials / no session" and must never trigger a token refresh.
// (/auth/me and /auth/sessions DO refresh: the access token is short-lived, so the session probe needs it.)
const NO_REFRESH_PATHS = ["/auth/login", "/auth/register", "/auth/refresh", "/auth/logout", "/auth/logout-all"];

type RetriableConfig = AxiosRequestConfig & { _authRetried?: boolean };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let refreshInFlight: Promise<boolean> | null = null;

/**
 * Single-flight refresh: concurrent 401s share one POST /auth/refresh.
 * Resolves true when the original request should be retried.
 * A 409 means another tab/request rotated the token moments ago; its cookies are already set, so wait briefly.
 */
function refreshSession(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = api
      .post("/auth/refresh")
      .then(() => true)
      .catch(async (err) => {
        if (axios.isAxiosError(err) && err.response?.status === 409) {
          await sleep(300);
          return true;
        }
        return false;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

function redirectToLogin(url: string) {
  if (typeof window === "undefined") return;
  const path = window.location.pathname;
  // Auth endpoints handle their own 401s (bad credentials, session probe).
  const isAuthCall = url.startsWith("/auth/");
  if (!isAuthCall && !PUBLIC_PATHS.includes(path)) {
    const next = encodeURIComponent(path + window.location.search);
    // Full reload outside React tree so all client state is cleared.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign(`/login?next=${next}`);
  }
}

api.interceptors.response.use(
  (res) => res,
  async (error) => {
    if (typeof window !== "undefined" && axios.isAxiosError(error) && error.response?.status === 401) {
      const config = error.config as RetriableConfig | undefined;
      const url = config?.url ?? "";
      const path = url.split("?")[0];

      if (config && !config._authRetried && !NO_REFRESH_PATHS.includes(path)) {
        config._authRetried = true;
        if (await refreshSession()) {
          // Retry exactly once; a second 401 falls through to the redirect below.
          return api.request(config);
        }
      }
      redirectToLogin(url);
    }
    return Promise.reject(error);
  },
);

export const projectPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;
