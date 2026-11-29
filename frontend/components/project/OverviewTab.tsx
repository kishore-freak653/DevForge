"use client";

import { ArrowRight, Box, Calendar, Layers, Rocket } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useFetch } from "@/lib/hooks";
import { listDeployments } from "@/lib/resources";
import type { Environment, Project, ProjectTab, Service } from "@/lib/types";
import { formatDate, timeAgo } from "@/lib/utils";
import { StatusBadge } from "../StatusBadge";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card";
import { Skeleton } from "../ui/Skeleton";


function Stat({
  icon: Icon,
  label,
  value,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  value: React.ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
    >
      <Card className="p-4 transition-colors group-hover:border-zinc-300 dark:group-hover:border-zinc-700">
        <div className="flex items-center justify-between text-zinc-500">
          <span className="text-xs font-medium uppercase tracking-wide">{label}</span>
          <Icon className="h-4 w-4" />
        </div>
        <p className="mt-2 text-2xl font-semibold tabular-nums">{value}</p>
      </Card>
    </button>
  );
}

export function OverviewTab({
  project,
  services,
  environments,
  loading,
  onNavigate,
}: {
  project: Project;
  services: Service[];
  environments: Environment[];
  loading: boolean;
  onNavigate: (tab: ProjectTab) => void;
}) {
  const deployments = useFetch(`overview-deployments:${project.id}`, () => listDeployments(project.id));
  const recent = (deployments.data ?? []).slice(0, 5);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat icon={Layers} label="Services" value={loading ? "–" : services.length} onClick={() => onNavigate("services")} />
        <Stat
          icon={Box}
          label="Environments"
          value={loading ? "–" : environments.length}
          onClick={() => onNavigate("environments")}
        />
        <Stat
          icon={Rocket}
          label="Deployments"
          value={deployments.loading ? "–" : (deployments.data?.length ?? 0)}
          onClick={() => onNavigate("deployments")}
        />
        <Stat icon={Calendar} label="Created" value={<span className="text-base">{timeAgo(project.createdAt)}</span>} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Recent deployments</CardTitle>
            <button
              type="button"
              onClick={() => onNavigate("deployments")}
              className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              View all <ArrowRight className="h-3 w-3" />
            </button>
          </CardHeader>
          <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {deployments.loading ? (
              <div className="space-y-3 p-5">
                {Array.from({ length: 3 }).map((_, i) => (
                  <Skeleton key={i} className="h-6 w-full" />
                ))}
              </div>
            ) : recent.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-zinc-500">
                {deployments.error ? deployments.error : "No deployments yet."}
              </p>
            ) : (
              recent.map((d) => (
                <div key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
                  <StatusBadge status={d.status} />
                  <span className="font-medium">{d.service?.name ?? "service"}</span>
                  <span className="text-zinc-500">→ {d.environment?.name ?? "env"}</span>
                  <span className="ml-auto text-xs text-zinc-500">{timeAgo(d.createdAt)}</span>
                </div>
              ))
            )}
          </div>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-xs text-zinc-500">Description</dt>
                <dd className="mt-0.5">{project.description || <span className="text-zinc-500">—</span>}</dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500">Repository</dt>
                <dd className="mt-0.5 break-all font-mono text-xs">
                  {project.githubOwner}/{project.githubRepository}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500">Branch</dt>
                <dd className="mt-0.5 font-mono text-xs">{project.githubBranch || "main"}</dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500">Last updated</dt>
                <dd className="mt-0.5">{formatDate(project.updatedAt)}</dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500">Project ID</dt>
                <dd className="mt-0.5 break-all font-mono text-xs text-zinc-500">{project.id}</dd>
              </div>
            </dl>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
