import { randomUUID } from "node:crypto";
import type { DeploymentEvent, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { listen, notify } from "../lib/pgListener.js";

export type DeploymentStatus =
  | "QUEUED"
  | "BUILDING"
  | "DEPLOYING"
  | "HEALTH_CHECK"
  | "RUNNING"
  | "FAILED"
  | "STOPPED"
  | "ROLLED_BACK";

export type DeploymentEventListener = (event: DeploymentEvent) => void;

/** Cross-process control message, e.g. { type: "deployment.stop", deploymentId }. */
export type ControlMessage = Record<string, unknown>;
export type ControlHandler = (message: ControlMessage) => unknown;

/** Result of parseEventPayload: the row inline, or only its id when it had to be fetched. */
export type ParsedEventPayload =
  | { deploymentId: string; event: DeploymentEvent; eventId?: undefined }
  | { deploymentId: string; eventId: string; event?: undefined };

export interface SeenSet {
  has(id: string): boolean;
  /** Returns true if newly added, false if already present. */
  add(id: string): boolean;
  readonly size: number;
}

export interface DeploymentEventDispatcher {
  subscribe(deploymentId: string, listener: DeploymentEventListener): () => void;
  hasListeners(deploymentId: string): boolean;
  hasSeen(eventId: string): boolean;
  dispatch(deploymentId: string, event: DeploymentEvent | null | undefined): boolean;
  readonly size: number;
}

const isThenable = (value: unknown): value is Promise<unknown> =>
  Boolean(value) && typeof (value as { catch?: unknown }).catch === "function"; // duck-typed promise check

export const DEPLOYMENT_STATUSES: readonly DeploymentStatus[] = Object.freeze<DeploymentStatus[]>([
  "QUEUED",
  "BUILDING",
  "DEPLOYING",
  "HEALTH_CHECK",
  "RUNNING",
  "FAILED",
  "STOPPED",
  "ROLLED_BACK",
]);

// In-progress statuses: only one deployment per service+environment may be in one of these.
// Typed as string[] so it can be checked against Deployment.status (a plain String column).
export const ACTIVE_STATUSES: readonly string[] = Object.freeze<DeploymentStatus[]>([
  "QUEUED",
  "BUILDING",
  "DEPLOYING",
  "HEALTH_CHECK",
]);

export const EVENT_TYPES = Object.freeze({
  STATUS_CHANGE: "STATUS_CHANGE",
  LOG: "LOG",
  ERROR: "ERROR",
  HEALTH_CHECK: "HEALTH_CHECK",
});

export const EVENTS_CHANNEL = "devforge_deploy_events";
export const CONTROL_CHANNEL = "devforge_control";
// Postgres hard limit is 8000 bytes; stay well under it.
export const MAX_INLINE_PAYLOAD_BYTES = 7500;

const MAX_MESSAGE_LENGTH = 2000;

/*
 * Delivery semantics (cross-process via Postgres LISTEN/NOTIFY, deduped by id):
 *
 * - recordEvent() inserts the row, delivers it immediately to subscribers in THIS process, then
 *   NOTIFYs EVENTS_CHANNEL. Every process (including the writer) receives the NOTIFY; each
 *   dispatcher remembers recently delivered event ids and drops duplicates, so the writer's own
 *   subscribers see each event exactly once. Local-first delivery also means dev/tests work with
 *   no DATABASE_URL or when the LISTEN connection is down (pgListener logs one warning).
 * - publishControl() works the same way with a generated message id.
 * - NOTIFY is fire-and-forget: a process whose LISTEN connection is down (between reconnects)
 *   misses events published in that window. SSE clients can recover via the events list endpoint.
 */

const truncate = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") return value ?? null;
  return value.length > MAX_MESSAGE_LENGTH ? `${value.slice(0, MAX_MESSAGE_LENGTH)}... [truncated]` : value;
};

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------

/**
 * Builds the NOTIFY payload string for an event. Inlines the full row when it fits under
 * maxBytes, otherwise sends only ids so receivers fetch the row from the database.
 */
export function buildEventPayload(
  deploymentId: string,
  event: { id: string },
  maxBytes: number = MAX_INLINE_PAYLOAD_BYTES,
): string {
  const full = JSON.stringify({ deploymentId, event });
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;
  return JSON.stringify({ deploymentId, eventId: event.id });
}

/** Restores the Prisma row shape (Date for createdAt) after a JSON round-trip. */
export function reviveEvent<T>(event: T): T {
  if (!event || typeof event !== "object") return event;
  if ("createdAt" in event && typeof event.createdAt === "string") {
    const date = new Date(event.createdAt);
    // Same shape as the input with createdAt as a Date (what the Prisma row type declares).
    if (!Number.isNaN(date.getTime())) return { ...event, createdAt: date } as T;
  }
  return event;
}

/**
 * Normalizes a received NOTIFY payload. Returns
 *   { deploymentId, event }   when the row is inline,
 *   { deploymentId, eventId } when the row must be fetched,
 *   null                      when malformed.
 */
export function parseEventPayload(payload: unknown): ParsedEventPayload | null {
  if (!payload || typeof payload !== "object" || !("deploymentId" in payload) || typeof payload.deploymentId !== "string") {
    return null;
  }
  if (
    "event" in payload &&
    payload.event &&
    typeof payload.event === "object" &&
    "id" in payload.event &&
    typeof payload.event.id === "string"
  ) {
    // The NOTIFY payload carries a JSON-serialised DeploymentEvent row (see buildEventPayload).
    return { deploymentId: payload.deploymentId, event: reviveEvent(payload.event) as DeploymentEvent };
  }
  if ("eventId" in payload && typeof payload.eventId === "string") {
    return { deploymentId: payload.deploymentId, eventId: payload.eventId };
  }
  return null;
}

/** Bounded set of recently seen ids (insertion-ordered eviction). */
export function createSeenSet(limit = 5000): SeenSet {
  const seen = new Set<string>();
  return {
    has: (id: string) => seen.has(id),
    /** Returns true if newly added, false if already present. */
    add(id: string) {
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > limit) {
        const oldest = seen.values().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
      return true;
    },
    get size() {
      return seen.size;
    },
  };
}

/**
 * In-process fan-out keyed by deploymentId, with id-based dedupe so an event that arrives both
 * locally and via NOTIFY is delivered once.
 */
export function createDispatcher({ seenLimit = 5000 }: { seenLimit?: number } = {}): DeploymentEventDispatcher {
  const listeners = new Map<string, Set<DeploymentEventListener>>(); // deploymentId -> Set<listener>
  const seen = createSeenSet(seenLimit);

  return {
    subscribe(deploymentId: string, listener: DeploymentEventListener) {
      let set = listeners.get(deploymentId);
      if (!set) {
        set = new Set();
        listeners.set(deploymentId, set);
      }
      set.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = listeners.get(deploymentId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(deploymentId);
      };
    },
    hasListeners(deploymentId: string) {
      return (listeners.get(deploymentId)?.size ?? 0) > 0;
    },
    hasSeen(eventId: string) {
      return seen.has(eventId);
    },
    /** Delivers to the deployment's listeners unless this event id was already delivered. */
    dispatch(deploymentId: string, event: DeploymentEvent | null | undefined) {
      if (!event || !event.id || !seen.add(event.id)) return false;
      const set = listeners.get(deploymentId);
      if (!set) return true;
      for (const listener of [...set]) {
        try {
          listener(event);
        } catch (error) {
          console.error("Deployment event listener failed:", error);
        }
      }
      return true;
    },
    get size() {
      return listeners.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Deployment events
// ---------------------------------------------------------------------------------------------

const dispatcher = createDispatcher();
let eventsUnlisten: (() => void) | null = null;

async function handleEventNotification(payload: unknown): Promise<void> {
  const parsed = parseEventPayload(payload);
  if (!parsed) return;
  const { deploymentId } = parsed;
  if (parsed.event) {
    dispatcher.dispatch(deploymentId, parsed.event);
    return;
  }
  // Oversized event: only fetch when someone here cares and we haven't delivered it already.
  if (!dispatcher.hasListeners(deploymentId) || dispatcher.hasSeen(parsed.eventId)) return;
  try {
    const event = await prisma.deploymentEvent.findUnique({ where: { id: parsed.eventId } });
    if (event && event.deploymentId === deploymentId) dispatcher.dispatch(deploymentId, event);
  } catch (error) {
    console.error("Unable to fetch deployment event from notification:", error);
  }
}

function ensureEventsListener() {
  if (!eventsUnlisten) eventsUnlisten = listen(EVENTS_CHANNEL, handleEventNotification);
}

/**
 * Persists a DeploymentEvent and broadcasts it to subscribers in every process. Never throws.
 */
export async function recordEvent(
  deploymentId: string,
  type: string,
  message?: string | null,
  metadata?: Prisma.InputJsonValue | null,
): Promise<DeploymentEvent | null> {
  let event: DeploymentEvent;
  try {
    event = await prisma.deploymentEvent.create({
      data: {
        deploymentId,
        type,
        message: truncate(message),
        metadata: metadata ?? undefined,
      },
    });
  } catch (error) {
    console.error("Unable to record deployment event:", error);
    return null;
  }
  dispatcher.dispatch(deploymentId, event);
  try {
    await notify(EVENTS_CHANNEL, buildEventPayload(deploymentId, event));
  } catch (error) {
    console.error("Unable to publish deployment event:", error);
  }
  return event;
}

/**
 * Updates Deployment.status and records a STATUS_CHANGE event.
 */
export async function setStatus(
  deploymentId: string,
  status: DeploymentStatus,
  message?: string | null,
  metadata?: Prisma.InputJsonObject | null,
): Promise<void> {
  if (!DEPLOYMENT_STATUSES.includes(status)) {
    throw new Error(`Unknown deployment status: ${status}`);
  }
  await prisma.deployment.update({ where: { id: deploymentId }, data: { status } });
  await recordEvent(deploymentId, EVENT_TYPES.STATUS_CHANGE, message ?? `Status changed to ${status}`, {
    ...(metadata ?? {}),
    status,
  });
}

/**
 * Subscribes to new events for a deployment (from any process). Returns an unsubscribe function.
 */
export function subscribe(deploymentId: string, listener: DeploymentEventListener): () => void {
  ensureEventsListener();
  return dispatcher.subscribe(deploymentId, listener);
}

// ---------------------------------------------------------------------------------------------
// Control messages (e.g. { type: "deployment.stop", deploymentId })
// ---------------------------------------------------------------------------------------------

const controlHandlers = new Set<ControlHandler>();
const controlSeen = createSeenSet(2000);
let controlUnlisten: (() => void) | null = null;

const CONTROL_ID_KEY = "_controlId";

function deliverControl(envelope: unknown): void {
  if (!envelope || typeof envelope !== "object") return;
  // Non-null object checked above; control envelopes are JSON objects keyed by string.
  const record = envelope as Record<string, unknown>;
  const id = record[CONTROL_ID_KEY];
  if (typeof id !== "string" || !controlSeen.add(id)) return;
  const { [CONTROL_ID_KEY]: _omit, ...message } = record;
  for (const handler of [...controlHandlers]) {
    try {
      const result = handler(message);
      if (isThenable(result)) {
        result.catch((error: unknown) => console.error("Control handler failed:", error));
      }
    } catch (error) {
      console.error("Control handler failed:", error);
    }
  }
}

/**
 * Broadcasts a small JSON control message to every process (including this one). Delivered
 * once per process. Resolves to true if it was published cross-process.
 */
export async function publishControl(message: ControlMessage): Promise<boolean> {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw new TypeError("Control message must be a plain object");
  }
  const envelope = { ...message, [CONTROL_ID_KEY]: randomUUID() };
  if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > MAX_INLINE_PAYLOAD_BYTES) {
    throw new Error("Control message is too large");
  }
  deliverControl(envelope);
  return notify(CONTROL_CHANNEL, envelope);
}

/**
 * Registers a handler for control messages from any process. Returns an unsubscribe function.
 */
export function onControl(handler: ControlHandler): () => void {
  if (typeof handler !== "function") throw new TypeError("handler must be a function");
  if (!controlUnlisten) controlUnlisten = listen(CONTROL_CHANNEL, deliverControl);
  controlHandlers.add(handler);
  return () => {
    controlHandlers.delete(handler);
  };
}
