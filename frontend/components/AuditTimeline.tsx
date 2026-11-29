"use client";

import { useState } from "react";
import { Box, FolderKanban, History, KeyRound, Layers, Link2, Rocket, User as UserIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useFetch } from "@/lib/hooks";
import { listAuditLogs } from "@/lib/resources";
import type { AuditLog } from "@/lib/types";
import { getErrorMessage } from "@/lib/errors";
import { cn, formatDate, timeAgo } from "@/lib/utils";
import { Button } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";
import { Skeleton } from "./ui/Skeleton";
import { useToast } from "./ui/Toast";

const ENTITY_ICONS: Record<string, LucideIcon> = {
  project: FolderKanban,
  service: Layers,
  environment: Box,
  environmentvariable: KeyRound,
  variable: KeyRound,
  envvariable: KeyRound,
  deployment: Rocket,
  servicedependency: Link2,
  dependency: Link2,
  user: UserIcon,
  github: UserIcon,
  githubaccount: UserIcon,
};

function actionTone(action: string) {
  const a = action.toLowerCase();
  if (a.includes("delete") || a.includes("remove") || a.includes("fail") || a.includes("disconnect"))
    return "bg-red-500";
  if (a.includes("create") || a.includes("add") || a.includes("connect") || a.includes("deploy"))
    return "bg-emerald-500";
  if (a.includes("rollback") || a.includes("stop")) return "bg-amber-500";
  return "bg-indigo-500";
}

function humanize(action: string) {
  return action
    .replace(/[._]/g, " ")
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());
}

function detailSummary(details: AuditLog["details"]): string | null {
  if (!details || typeof details !== "object") return null;
  const entries = Object.entries(details)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== "object")
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${String(v)}`);
  return entries.length ? entries.join(" · ") : null;
}

export function AuditTimeline({ projectId }: { projectId?: string }) {
  const toast = useToast();
  const { data, loading, error, reload, mutate } = useFetch(`audit:${projectId ?? "all"}`, () =>
    listAuditLogs(projectId),
  );
  const [loadingMore, setLoadingMore] = useState(false);

  if (loading) {
    return (
      <div className="space-y-5">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex gap-4">
            <Skeleton className="h-8 w-8 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (error && !data) {
    return (
      <EmptyState
        icon={History}
        title="Couldn't load activity"
        description={error}
        action={
          <Button variant="outline" onClick={reload}>
            Retry
          </Button>
        }
      />
    );
  }

  const logs = data?.logs ?? [];
  if (!logs.length) {
    return (
      <EmptyState
        icon={History}
        title="No activity yet"
        description="Changes to projects, services, environments and deployments will appear here."
      />
    );
  }

  async function loadMore() {
    if (!data?.nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await listAuditLogs(projectId, data.nextCursor);
      mutate((prev) => ({ logs: [...(prev?.logs ?? []), ...page.logs], nextCursor: page.nextCursor }));
    } catch (err) {
      toast.error("Couldn't load more", getErrorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      <ol className="relative">
        {logs.map((log, i) => {
          const Icon = ENTITY_ICONS[log.entityType?.toLowerCase().replace(/[^a-z]/g, "")] ?? History;
          const summary = detailSummary(log.details);
          return (
            <li key={log.id} className="relative flex gap-4 pb-6">
              {i < logs.length - 1 && (
                <span className="absolute left-4 top-9 -bottom-0 w-px bg-zinc-200 dark:bg-zinc-800" aria-hidden />
              )}
              <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
                <Icon className="h-3.5 w-3.5 text-zinc-500" />
                <span
                  className={cn(
                    "absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-white dark:ring-zinc-950",
                    actionTone(log.action),
                  )}
                />
              </div>
              <div className="min-w-0 flex-1 pt-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <p className="text-sm font-medium">{humanize(log.action)}</p>
                  <span className="text-xs text-zinc-500">{log.entityType}</span>
                </div>
                {summary && <p className="mt-0.5 truncate text-sm text-zinc-500 dark:text-zinc-400">{summary}</p>}
                <p className="mt-0.5 font-mono text-xs text-zinc-400" title={formatDate(log.createdAt)}>
                  {timeAgo(log.createdAt)} · {log.entityId?.slice(0, 8)}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {data?.nextCursor && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={loadMore} loading={loadingMore}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
