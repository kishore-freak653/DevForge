"use client";

import { useEffect, useRef, useState } from "react";
import { API_URL, projectPath } from "@/lib/api";
import { getDeploymentEvents } from "@/lib/resources";
import type { DeploymentEvent } from "@/lib/types";
import { cn, formatTime } from "@/lib/utils";

type Mode = "connecting" | "live" | "polling";

const TYPE_COLORS: Record<string, string> = {
  QUEUED: "text-zinc-400",
  BUILDING: "text-sky-400",
  DEPLOYING: "text-violet-400",
  HEALTH_CHECK: "text-amber-400",
  RUNNING: "text-emerald-400",
  SUCCESS: "text-emerald-400",
  FAILED: "text-red-400",
  ERROR: "text-red-400",
  STOPPED: "text-zinc-400",
  ROLLED_BACK: "text-amber-400",
  WARN: "text-amber-400",
  WARNING: "text-amber-400",
};

function typeColor(type: string) {
  const t = type.toUpperCase();
  if (TYPE_COLORS[t]) return TYPE_COLORS[t];
  if (t.includes("ERROR") || t.includes("FAIL")) return "text-red-400";
  if (t.includes("WARN")) return "text-amber-400";
  return "text-indigo-300";
}

function merge(prev: DeploymentEvent[], incoming: DeploymentEvent[]): DeploymentEvent[] {
  if (!incoming.length) return prev;
  const map = new Map(prev.map((e) => [e.id, e]));
  let changed = false;
  for (const e of incoming) {
    if (!e || !e.id) continue;
    if (!map.has(e.id)) changed = true;
    map.set(e.id, e);
  }
  if (!changed) return prev;
  return [...map.values()].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

function isEvent(v: unknown): v is DeploymentEvent {
  return Boolean(v && typeof v === "object" && "id" in v && ("type" in v || "message" in v));
}

/** Extracts events (and whether a status signal was included) from an arbitrary SSE payload. */
function parsePayload(raw: string): { events: DeploymentEvent[]; signal: boolean } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { events: [], signal: false };
  }
  const out: DeploymentEvent[] = [];
  let signal = false;
  const visit = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if ("status" in o) signal = true;
    if (isEvent(o)) out.push(o);
    if (o.event) visit(o.event);
    if (o.events) visit(o.events);
    if (o.deployment) visit((o.deployment as Record<string, unknown>).events);
  };
  visit(data);
  return { events: out, signal };
}

export function LogViewer({
  projectId,
  deploymentId,
  initialEvents,
  live,
  onSignal,
}: {
  projectId: string;
  deploymentId: string;
  initialEvents: DeploymentEvent[];
  live: boolean;
  /** Called when the stream reports something that may change deployment status. */
  onSignal: () => void;
}) {
  const [events, setEvents] = useState<DeploymentEvent[]>(() => merge([], initialEvents));
  const [mode, setMode] = useState<Mode>("connecting");
  const containerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const lastTsRef = useRef<string | undefined>(undefined);
  const onSignalRef = useRef(onSignal);

  useEffect(() => {
    onSignalRef.current = onSignal;
  });

  // Merge in events delivered via the deployment detail refresh.
  useEffect(() => {
    if (initialEvents.length) setEvents((prev) => merge(prev, initialEvents)); // eslint-disable-line react-hooks/set-state-in-effect
  }, [initialEvents]);

  useEffect(() => {
    lastTsRef.current = events[events.length - 1]?.createdAt;
    const el = containerRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  useEffect(() => {
    if (!live) return;
    let closed = false;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const add = (evs: DeploymentEvent[]) => setEvents((prev) => merge(prev, evs));

    const startPolling = () => {
      setMode("polling");
      const tick = async () => {
        try {
          const evs = await getDeploymentEvents(projectId, deploymentId, lastTsRef.current);
          if (!closed) {
            add(evs);
            if (evs.length) onSignalRef.current();
          }
        } catch {
          /* keep trying */
        }
        if (!closed) timer = setTimeout(tick, 2000);
      };
      tick();
    };

    if (typeof window !== "undefined" && "EventSource" in window) {
      try {
        es = new EventSource(`${API_URL}${projectPath(projectId)}/deployments/${deploymentId}/stream`, {
          withCredentials: true,
        });
        const handle = (e: MessageEvent) => {
          const { events: evs, signal } = parsePayload(String(e.data));
          add(evs);
          if (signal || evs.length) onSignalRef.current();
        };
        es.onopen = () => setMode("live");
        es.onmessage = handle;
        for (const name of ["event", "log", "status", "deployment", "done", "end", "complete"]) {
          es.addEventListener(name, handle as EventListener);
        }
        es.onerror = () => {
          es?.close();
          es = null;
          if (!closed) {
            onSignalRef.current();
            startPolling();
          }
        };
      } catch {
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, [live, projectId, deploymentId]);

  const indicator = !live
    ? { label: "Ended", cls: "bg-zinc-500" }
    : mode === "live"
      ? { label: "Live", cls: "bg-emerald-500 animate-pulse" }
      : mode === "polling"
        ? { label: "Polling", cls: "bg-amber-500 animate-pulse" }
        : { label: "Connecting", cls: "bg-zinc-400 animate-pulse" };

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2">
        <span className="font-mono text-xs text-zinc-500">logs</span>
        <span className="flex items-center gap-1.5 text-xs text-zinc-400">
          <span className={cn("h-1.5 w-1.5 rounded-full", indicator.cls)} />
          {indicator.label}
        </span>
      </div>
      <div
        ref={containerRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="scrollbar-thin h-80 overflow-auto p-4 font-mono text-xs leading-6 text-zinc-300"
        role="log"
        aria-live="polite"
      >
        {events.length === 0 ? (
          <p className="text-zinc-600">{live ? "Waiting for events…" : "No events recorded."}</p>
        ) : (
          events.map((e) => (
            <div key={e.id} className="flex gap-3 whitespace-pre-wrap break-words">
              <span className="shrink-0 text-zinc-600">{formatTime(e.createdAt)}</span>
              <span className={cn("w-24 shrink-0 truncate sm:w-28", typeColor(e.type ?? ""))} title={e.type}>
                {e.type}
              </span>
              <span className="min-w-0 flex-1">{e.message ?? ""}</span>
            </div>
          ))
        )}
        {live && events.length > 0 && <span className="inline-block h-3.5 w-1.5 animate-pulse bg-zinc-500" />}
      </div>
    </div>
  );
}
