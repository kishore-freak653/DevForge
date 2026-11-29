import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** CSS-only tooltip shown on hover / focus-within. */
export function Tooltip({ content, children, className }: { content: ReactNode; children: ReactNode; className?: string }) {
  return (
    <span className={cn("group/tt relative inline-flex", className)}>
      {children}
      <span
        role="tooltip"
        className={cn(
          "pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 -translate-x-1/2 whitespace-nowrap rounded-md bg-zinc-900 px-2 py-1 text-xs font-medium text-white opacity-0 shadow-lg transition-opacity",
          "group-hover/tt:opacity-100 group-focus-within/tt:opacity-100 dark:bg-zinc-100 dark:text-zinc-900",
        )}
      >
        {content}
      </span>
    </span>
  );
}
