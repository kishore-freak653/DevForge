"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FolderKanban, GitBranch, Plus, Search } from "lucide-react";
import { Github } from "@/components/GithubIcon";
import { PageHeader } from "@/components/AppShell";
import { NewProjectModal } from "@/components/project/NewProjectModal";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { SkeletonCard } from "@/components/ui/Skeleton";
import { useFetch } from "@/lib/hooks";
import { listProjects } from "@/lib/resources";
import { timeAgo } from "@/lib/utils";

export default function DashboardPage() {
  const router = useRouter();
  const { data: projects, loading, error, reload } = useFetch("projects", listProjects);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (projects ?? []).filter(
      (p) =>
        !q ||
        p.name.toLowerCase().includes(q) ||
        `${p.githubOwner}/${p.githubRepository}`.toLowerCase().includes(q),
    );
  }, [projects, query]);

  return (
    <>
      <PageHeader
        title="Projects"
        description="All your applications and their deployments."
        actions={
          <Button onClick={() => setOpen(true)}>
            <Plus className="h-4 w-4" /> New project
          </Button>
        }
      />

      {(projects?.length ?? 0) > 0 && (
        <div className="relative mb-6 max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search projects…"
            aria-label="Search projects"
            className="h-10 w-full rounded-xl border border-zinc-200/80 bg-white pl-9 pr-3 text-sm shadow-sm placeholder:text-zinc-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/25 dark:border-zinc-800 dark:bg-zinc-900/70"
          />
        </div>
      )}

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      ) : error && !projects ? (
        <EmptyState
          icon={FolderKanban}
          title="Couldn't load projects"
          description={error}
          action={
            <Button variant="outline" onClick={reload}>
              Retry
            </Button>
          }
        />
      ) : !projects?.length ? (
        <EmptyState
          icon={FolderKanban}
          title="No projects yet"
          description="Create your first project by connecting a GitHub repository."
          action={
            <Button onClick={() => setOpen(true)}>
              <Plus className="h-4 w-4" /> New project
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <p className="py-12 text-center text-sm text-zinc-500">No projects match “{query}”.</p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((p) => (
            <Link
              key={p.id}
              href={`/projects/${p.id}`}
              className="group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <Card className="flex h-full flex-col p-5 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:border-indigo-300 group-hover:shadow-lg group-hover:shadow-zinc-900/5 dark:group-hover:border-indigo-700/70">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500/20 to-violet-500/20 text-sm font-semibold text-indigo-600 ring-1 ring-inset ring-indigo-500/20 dark:text-indigo-300">
                    {p.name.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <h3 className="truncate font-medium">{p.name}</h3>
                    <p className="truncate text-sm text-zinc-500 dark:text-zinc-400">
                      {p.description || "No description"}
                    </p>
                  </div>
                </div>
                <div className="mt-5 space-y-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                  <p className="flex items-center gap-1.5 truncate font-mono">
                    <Github className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      {p.githubOwner}/{p.githubRepository}
                    </span>
                  </p>
                  <p className="flex items-center gap-1.5 font-mono">
                    <GitBranch className="h-3.5 w-3.5 shrink-0" />
                    {p.githubBranch || "main"}
                  </p>
                </div>
                <p className="mt-auto pt-4 text-xs text-zinc-400">Updated {timeAgo(p.updatedAt ?? p.createdAt)}</p>
              </Card>
            </Link>
          ))}
        </div>
      )}

      <NewProjectModal
        open={open}
        onClose={() => setOpen(false)}
        onCreated={(project) => {
          if (project?.id) router.push(`/projects/${project.id}`);
          else reload();
        }}
      />
    </>
  );
}
