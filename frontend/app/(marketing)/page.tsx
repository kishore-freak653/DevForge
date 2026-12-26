import Link from "next/link";
import {
  ArrowRight,
  GitBranch,
  History,
  KeyRound,
  Layers,
  Network,
  RotateCcw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";

const FEATURES = [
  {
    icon: GitBranch,
    title: "Git-connected projects",
    body: "Link a GitHub repository and branch. Pick from your repos or point at any owner/repo.",
  },
  {
    icon: Layers,
    title: "Multi-service apps",
    body: "Define services with images, ports, replicas and rollout strategy — all per project.",
  },
  {
    icon: Network,
    title: "Dependency graph",
    body: "Declare which services depend on which, and see the topology at a glance.",
  },
  {
    icon: KeyRound,
    title: "Encrypted env vars",
    body: "Per-environment secrets encrypted at rest. Values are write-only — never sent back.",
  },
  {
    icon: Terminal,
    title: "Live deployment logs",
    body: "Stream build and rollout events in real time as your deployment moves through each phase.",
  },
  {
    icon: RotateCcw,
    title: "One-click rollback",
    body: "Something broke? Roll back to a previous deployment or stop a running one instantly.",
  },
  {
    icon: History,
    title: "Full audit trail",
    body: "Every change to projects, services and secrets is recorded in a searchable activity log.",
  },
  {
    icon: ShieldCheck,
    title: "Self-hosted",
    body: "Runs on your infrastructure. Your code, your containers, your data.",
  },
];

const LOG_LINES: Array<[string, string, string]> = [
  ["12:04:01", "QUEUED", "Deployment queued for api@production"],
  ["12:04:02", "BUILDING", "Pulling ghcr.io/acme/api:3f9c2a1"],
  ["12:04:09", "BUILDING", "Image ready (142 MB)"],
  ["12:04:10", "DEPLOYING", "Rolling update — 3 replicas"],
  ["12:04:18", "HEALTH_CHECK", "GET /healthz → 200 OK"],
  ["12:04:19", "RUNNING", "api is live on :8080"],
];

const levelColor: Record<string, string> = {
  QUEUED: "text-zinc-400",
  BUILDING: "text-sky-400",
  DEPLOYING: "text-violet-400",
  HEALTH_CHECK: "text-amber-400",
  RUNNING: "text-emerald-400",
};

export default function LandingPage() {
  return (
    <div className="relative flex min-h-screen flex-col overflow-x-hidden">
      <header className="sticky top-0 z-30 border-b border-zinc-200/70 bg-white/70 backdrop-blur dark:border-zinc-800/70 dark:bg-zinc-950/70">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
          <Logo />
          <nav className="flex items-center gap-1 sm:gap-2">
            <ThemeToggle />
            <Link
              href="/login"
              className="rounded-lg px-3 py-2 text-sm font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
            >
              Log in
            </Link>
            <Link
              href="/register"
              className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-950"
            >
              Sign up
            </Link>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        {/* Hero */}
        <section className="relative">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(99,102,241,0.18),transparent_60%)]"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,rgba(113,113,122,0.08)_1px,transparent_1px),linear-gradient(to_bottom,rgba(113,113,122,0.08)_1px,transparent_1px)] bg-[size:48px_48px] [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_70%)]"
          />
          <div className="relative mx-auto max-w-6xl px-4 pb-16 pt-20 text-center sm:px-6 sm:pt-28">
            <span className="inline-flex items-center gap-2 rounded-full border border-zinc-200 bg-white/60 px-3 py-1 text-xs font-medium text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Self-hosted deployment platform
            </span>
            <h1 className="mx-auto mt-6 max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
              Ship your services <span className="text-gradient">without the platform tax</span>
            </h1>
            <p className="mx-auto mt-5 max-w-xl text-base text-zinc-600 text-pretty sm:text-lg dark:text-zinc-400">
              DevForge gives you a Vercel-style workflow on your own servers — Git-connected projects, multi-service
              deployments, encrypted secrets and live logs.
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Link
                href="/register"
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-6 text-sm font-medium text-white shadow-lg shadow-indigo-900/20 hover:bg-indigo-500 sm:w-auto"
              >
                Get started <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/login"
                className="inline-flex h-11 w-full items-center justify-center rounded-lg border border-zinc-200 bg-white px-6 text-sm font-medium hover:bg-zinc-50 sm:w-auto dark:border-zinc-800 dark:bg-zinc-950 dark:hover:bg-zinc-900"
              >
                Log in to dashboard
              </Link>
            </div>

            {/* Terminal preview */}
            <div className="mx-auto mt-16 max-w-3xl overflow-hidden rounded-xl border border-zinc-200 bg-zinc-950 text-left shadow-2xl shadow-indigo-950/20 dark:border-zinc-800">
              <div className="flex items-center gap-1.5 border-b border-zinc-800 px-4 py-3">
                <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
                <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
                <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
                <span className="ml-3 truncate font-mono text-xs text-zinc-500">deployments / api / production</span>
              </div>
              <div className="overflow-x-auto p-4 font-mono text-xs leading-6 sm:text-[13px]">
                {LOG_LINES.map(([t, lvl, msg]) => (
                  <div key={t} className="flex gap-3 whitespace-nowrap">
                    <span className="text-zinc-600">{t}</span>
                    <span className={`w-28 shrink-0 ${levelColor[lvl]}`}>{lvl}</span>
                    <span className="text-zinc-300">{msg}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Features */}
        <section className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="max-w-2xl">
            <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Everything you need to deploy</h2>
            <p className="mt-3 text-zinc-600 dark:text-zinc-400">
              From repository to running container, with the guardrails a team needs.
            </p>
          </div>
          <div className="mt-10 grid gap-px overflow-hidden rounded-xl border border-zinc-200 bg-zinc-200 sm:grid-cols-2 lg:grid-cols-4 dark:border-zinc-800 dark:bg-zinc-800">
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <div key={title} className="group bg-white p-6 transition-colors hover:bg-zinc-50/80 dark:bg-zinc-950 dark:hover:bg-zinc-900/60">
                <Icon className="h-5 w-5 text-indigo-500" />
                <h3 className="mt-4 text-sm font-semibold">{title}</h3>
                <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">{body}</p>
              </div>
            ))}
          </div>
        </section>

        {/* CTA */}
        <section className="mx-auto max-w-6xl px-4 pb-24 sm:px-6">
          <div className="relative overflow-hidden rounded-2xl border border-zinc-200 bg-zinc-50 px-6 py-14 text-center dark:border-zinc-800 dark:bg-zinc-900/50">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_bottom,rgba(99,102,241,0.18),transparent_65%)]"
            />
            <h2 className="relative text-2xl font-semibold tracking-tight sm:text-3xl">Ready to forge your first deploy?</h2>
            <p className="relative mx-auto mt-3 max-w-md text-zinc-600 dark:text-zinc-400">
              Create an account, connect GitHub, and have a service running in minutes.
            </p>
            <Link
              href="/register"
              className="relative mt-8 inline-flex h-11 items-center gap-2 rounded-lg bg-indigo-600 px-6 text-sm font-medium text-white hover:bg-indigo-500"
            >
              Create free account <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-zinc-200 dark:border-zinc-800">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 py-6 text-sm text-zinc-500 sm:flex-row sm:px-6">
          <span>© {new Date().getFullYear()} DevForge</span>
          <span>Built for teams who self-host.</span>
        </div>
      </footer>
    </div>
  );
}
