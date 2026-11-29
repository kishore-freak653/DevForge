import { Hammer } from "lucide-react";
import { Badge, type BadgeTone } from "./ui/Badge";
import { IN_PROGRESS_STATUSES } from "@/lib/types";
import { cn } from "@/lib/utils";

const TONES: Record<string, BadgeTone> = {
  QUEUED: "zinc",
  BUILDING: "blue",
  DEPLOYING: "violet",
  HEALTH_CHECK: "amber",
  RUNNING: "green",
  FAILED: "red",
  STOPPED: "neutral",
  ROLLED_BACK: "amber",
};

const DOTS: Record<string, string> = {
  QUEUED: "bg-zinc-400",
  BUILDING: "bg-sky-500",
  DEPLOYING: "bg-violet-500",
  HEALTH_CHECK: "bg-amber-500",
  RUNNING: "bg-emerald-500",
  FAILED: "bg-red-500",
  STOPPED: "bg-zinc-500",
  ROLLED_BACK: "bg-amber-500",
};

export function statusLabel(status: string) {
  return status
    .toLowerCase()
    .split("_")
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join(" ");
}

export function StatusBadge({ status }: { status: string }) {
  const inProgress = IN_PROGRESS_STATUSES.includes(status);
  const dot = DOTS[status] ?? "bg-zinc-400";
  return (
    <Badge tone={TONES[status] ?? "neutral"}>
      {status === "BUILDING" ? (
        <Hammer className="h-3 w-3 origin-bottom-left animate-hammer motion-reduce:animate-none" aria-hidden />
      ) : (
        <span className="relative flex h-1.5 w-1.5">
          {inProgress && (
            <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-75", dot)} />
          )}
          <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", dot)} />
        </span>
      )}
      {statusLabel(status)}
    </Badge>
  );
}
