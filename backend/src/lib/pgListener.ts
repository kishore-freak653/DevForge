import pg from "pg";
import { errorMessage } from "./errorInfo.js";
import { prisma } from "./prisma.js";

/** Receives a parsed JSON payload. May return a promise; rejections are logged. */
export type NotificationHandler = (payload: unknown) => unknown;

/**
 * Cross-process pub/sub over PostgreSQL LISTEN/NOTIFY.
 *
 * - One dedicated pg.Client per process holds every LISTEN (not Prisma, not a pool client:
 *   LISTEN is session-scoped and pooled connections get recycled). It is created lazily on
 *   the first listen() call, so importing this module never opens a connection.
 * - The client reconnects with exponential backoff (1s..30s) and re-issues LISTEN for every
 *   channel that still has handlers.
 * - notify() goes through Prisma with a parameterized `SELECT pg_notify($1, $2)`.
 * - If DATABASE_URL is missing or the LISTEN connection is down, listen() still registers the
 *   handler (it will fire once a connection is established); callers are expected to deliver
 *   locally as well (see deploymentEvents.js). isListenerConnected() reports the state.
 */

export const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
export const MAX_NOTIFY_BYTES = 8000;

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export function isValidChannel(channel: unknown): channel is string {
  return typeof channel === "string" && CHANNEL_PATTERN.test(channel);
}

export function assertChannel(channel: unknown): string {
  if (!isValidChannel(channel)) {
    throw new Error(`Invalid LISTEN/NOTIFY channel name: ${String(channel)}`);
  }
  return channel;
}

/** Backoff for the n-th consecutive failed attempt (0-based): 1s, 2s, 4s ... capped at 30s. */
export function backoffDelay(attempt: number): number {
  return Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** Math.max(0, attempt));
}

const handlers = new Map<string, Set<NotificationHandler>>(); // channel -> Set<handler>
let client: pg.Client | null = null;
let connected = false;
let connecting = false;
let attempt = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let closed = false;
let warned = false;

const warnOnce = (message: string, error?: unknown) => {
  if (warned) return;
  warned = true;
  console.warn(`[pgListener] ${message}${error ? `: ${errorMessage(error)}` : ""}. Falling back to in-process delivery only.`);
};

export function isListenerConnected(): boolean {
  return connected;
}

const quoteIdent = (channel: string) => `"${assertChannel(channel)}"`;

const isThenable = (value: unknown): value is Promise<unknown> =>
  Boolean(value) && typeof (value as { catch?: unknown }).catch === "function"; // duck-typed promise check

function dispatch(channel: string, payload: string) {
  const set = handlers.get(channel);
  if (!set || set.size === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    console.error(`[pgListener] Ignoring non-JSON payload on ${channel}`);
    return;
  }
  for (const handler of [...set]) {
    try {
      const result = handler(parsed);
      if (isThenable(result)) {
        result.catch((error: unknown) => console.error(`[pgListener] Handler failed on ${channel}:`, error));
      }
    } catch (error) {
      console.error(`[pgListener] Handler failed on ${channel}:`, error);
    }
  }
}

function scheduleReconnect() {
  if (closed || reconnectTimer || handlers.size === 0) return;
  const delay = backoffDelay(attempt);
  attempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
  reconnectTimer.unref?.();
}

function dropClient() {
  const old = client;
  client = null;
  connected = false;
  if (old) {
    old.removeAllListeners();
    old.on("error", () => {}); // swallow late errors from the dead socket
    old.end().catch(() => {});
  }
}

async function connect() {
  if (closed || connecting || connected) return;
  if (!process.env.DATABASE_URL) {
    warnOnce("DATABASE_URL is not set");
    return;
  }
  connecting = true;
  const next = new pg.Client({ connectionString: process.env.DATABASE_URL, keepAlive: true });
  client = next;
  next.on("notification", (msg) => dispatch(msg.channel, msg.payload ?? ""));
  next.on("error", (error: Error) => {
    console.error("[pgListener] LISTEN connection error:", error.message ?? error);
    if (client === next) {
      dropClient();
      scheduleReconnect();
    }
  });
  next.on("end", () => {
    if (client === next) {
      dropClient();
      scheduleReconnect();
    }
  });
  try {
    await next.connect();
    for (const channel of handlers.keys()) {
      await next.query(`LISTEN ${quoteIdent(channel)}`);
    }
    if (client !== next || closed) {
      next.end().catch(() => {});
      return;
    }
    connected = true;
    if (attempt > 0) console.info("[pgListener] LISTEN connection (re)established");
    attempt = 0;
  } catch (error) {
    warnOnce("Unable to open LISTEN connection", error);
    if (client === next) {
      dropClient();
      scheduleReconnect();
    }
  } finally {
    connecting = false;
  }
}

/**
 * Registers a handler for JSON payloads on a channel. Returns an unsubscribe function.
 * Lazily opens the shared LISTEN connection.
 */
export function listen(channel: string, handler: NotificationHandler): () => void {
  assertChannel(channel);
  if (typeof handler !== "function") throw new TypeError("handler must be a function");
  closed = false;

  let set = handlers.get(channel);
  const isNewChannel = !set;
  if (!set) {
    set = new Set();
    handlers.set(channel, set);
  }
  set.add(handler);

  if (connected && client && isNewChannel) {
    client.query(`LISTEN ${quoteIdent(channel)}`).catch((error: unknown) => {
      console.error(`[pgListener] LISTEN ${channel} failed:`, errorMessage(error));
    });
  } else if (!client && !reconnectTimer) {
    void connect();
  }

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = handlers.get(channel);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      handlers.delete(channel);
      if (connected && client) {
        client.query(`UNLISTEN ${quoteIdent(channel)}`).catch(() => {});
      }
    }
  };
}

/**
 * Sends a JSON payload on a channel via parameterized pg_notify. Resolves to true when sent,
 * false when skipped (no DATABASE_URL) or failed. Never throws for transport errors; throws
 * only for an invalid channel or an oversized payload.
 */
export async function notify(channel: string, payloadObject: unknown): Promise<boolean> {
  assertChannel(channel);
  const payload = typeof payloadObject === "string" ? payloadObject : JSON.stringify(payloadObject);
  if (Buffer.byteLength(payload, "utf8") >= MAX_NOTIFY_BYTES) {
    throw new Error(`NOTIFY payload exceeds ${MAX_NOTIFY_BYTES} bytes`);
  }
  if (!process.env.DATABASE_URL) return false;
  try {
    await prisma.$executeRaw`SELECT pg_notify(${channel}, ${payload})`;
    return true;
  } catch (error) {
    console.error(`[pgListener] NOTIFY ${channel} failed:`, errorMessage(error));
    return false;
  }
}

/** Closes the LISTEN connection and drops all handlers. */
export async function closeListener(): Promise<void> {
  closed = true;
  handlers.clear();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const old = client;
  client = null;
  connected = false;
  attempt = 0;
  if (old) {
    old.removeAllListeners();
    old.on("error", () => {});
    await old.end().catch(() => {});
  }
}
