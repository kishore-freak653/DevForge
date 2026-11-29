import type { ReactNode } from "react";

export const fieldClass =
  "w-full rounded-lg border bg-white px-3 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors " +
  "focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500 " +
  "disabled:cursor-not-allowed disabled:opacity-60 " +
  "dark:bg-zinc-900/60 dark:text-zinc-100 dark:placeholder:text-zinc-500";

export const fieldBorder = (error?: string | boolean) =>
  error
    ? "border-red-500/70 focus:ring-red-500/30 focus:border-red-500"
    : "border-zinc-200 dark:border-zinc-800";

export function FieldWrapper({
  id,
  label,
  hint,
  error,
  children,
}: {
  id?: string;
  label?: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      {label && (
        <label htmlFor={id} className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
          {label}
        </label>
      )}
      {children}
      {error ? (
        <p className="text-xs text-red-500" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-zinc-500">{hint}</p>
      ) : null}
    </div>
  );
}
