import Link from "next/link";
import { cn } from "@/lib/utils";

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn("h-7 w-7", className)} aria-hidden>
      <rect width="32" height="32" rx="8" className="fill-indigo-600" />
      <path d="M9 22 L16 8 L23 22 Z" fill="none" stroke="white" strokeWidth="2.4" strokeLinejoin="round" />
      <path d="M12.5 17.5 H19.5" stroke="white" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

export function Logo({ href = "/", className }: { href?: string; className?: string }) {
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex items-center gap-2 rounded-md font-semibold tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500",
        className,
      )}
    >
      <LogoMark />
      <span>DevForge</span>
    </Link>
  );
}
