import { GitCommitHorizontal, Hand, RotateCcw, Zap } from "lucide-react";
import type { Deployment, DeploymentEvent } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Badge, type BadgeTone } from "../ui/Badge";

const TRIGGERS: Record<string, { label: string; tone: BadgeTone; icon: typeof Hand; title: string }> = {
  MANUAL: { label: "Manual", tone: "neutral", icon: Hand, title: "Started manually" },
  WEBHOOK: { label: "Push", tone: "indigo", icon: Zap, title: "Triggered by a push to GitHub" },
  ROLLBACK: { label: "Rollback", tone: "amber", icon: RotateCcw, title: "Rollback of a previous deployment" },
};

export function TriggerBadge({ trigger, className }: { trigger?: string | null; className?: string }) {
  const t = TRIGGERS[(trigger ?? "MANUAL").toUpperCase()] ?? TRIGGERS.MANUAL;
  const Icon = t.icon;
  return (
    <Badge tone={t.tone} title={t.title} className={cn("px-1.5 text-[10px]", className)}>
      <Icon className="h-3 w-3" />
      {t.label}
    </Badge>
  );
}

export const shortSha = (sha?: string | null) => (sha ? sha.slice(0, 7) : "");

/** First line of a commit message. */
export const commitTitle = (msg?: string | null) => (msg ?? "").split(/\r?\n/)[0]?.trim() ?? "";

export function CommitInfo({ deployment, className }: { deployment: Deployment; className?: string }) {
  if (!deployment.commitSha && !deployment.commitMessage) return null;
  const title = commitTitle(deployment.commitMessage);
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-xs text-zinc-500", className)}>
      <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0" />
      {deployment.commitSha && (
        <code className="shrink-0 font-mono text-zinc-700 dark:text-zinc-300" title={deployment.commitSha}>
          {shortSha(deployment.commitSha)}
        </code>
      )}
      {title && (
        <span className="truncate" title={deployment.commitMessage ?? undefined}>
          {title}
        </span>
      )}
    </span>
  );
}

function metaOf(e: DeploymentEvent): Record<string, unknown> | null {
  let m = e.metadata;
  if (typeof m === "string") {
    try {
      m = JSON.parse(m);
    } catch {
      return null;
    }
  }
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Record<string, unknown>) : null;
}

/** Public URL from the latest RUNNING STATUS_CHANGE event's metadata.url, if any. */
export function findPublicUrl(events?: DeploymentEvent[] | null): string | null {
  if (!events?.length) return null;
  const sorted = [...events].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  for (const e of sorted) {
    if (e.type !== "STATUS_CHANGE") continue;
    const m = metaOf(e);
    if (!m) continue;
    const status = typeof m.status === "string" ? m.status : null;
    if (status && status !== "RUNNING") continue;
    if (typeof m.url === "string" && /^https?:\/\//i.test(m.url)) return m.url;
  }
  return null;
}
