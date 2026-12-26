"use client";

import { use, useState } from "react";
import Link from "next/link";
import { Activity, ChevronLeft, FolderKanban, GitBranch, LayoutGrid, Layers, Rocket, Settings, Box } from "lucide-react";
import { Github } from "@/components/GithubIcon";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { Tabs, type TabItem } from "@/components/ui/Tabs";
import { OverviewTab } from "@/components/project/OverviewTab";
import { ServicesTab } from "@/components/project/ServicesTab";
import { EnvironmentsTab } from "@/components/project/EnvironmentsTab";
import { DeploymentsTab } from "@/components/project/DeploymentsTab";
import { SettingsTab } from "@/components/project/SettingsTab";
import { AuditTimeline } from "@/components/AuditTimeline";
import { Card } from "@/components/ui/Card";
import { useFetch } from "@/lib/hooks";
import { getProject, listEnvironments, listServices } from "@/lib/resources";
import type { ProjectTab } from "@/lib/types";

type Tab = ProjectTab;

const TABS: TabItem<Tab>[] = [
  { value: "overview", label: "Overview", icon: LayoutGrid },
  { value: "services", label: "Services", icon: Layers },
  { value: "environments", label: "Environments", icon: Box },
  { value: "deployments", label: "Deployments", icon: Rocket },
  { value: "activity", label: "Activity", icon: Activity },
  { value: "settings", label: "Settings", icon: Settings },
];

export default function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [tab, setTab] = useState<Tab>("overview");

  const project = useFetch(`project:${id}`, () => getProject(id));
  const services = useFetch(`services:${id}`, () => listServices(id));
  const environments = useFetch(`environments:${id}`, () => listEnvironments(id));

  if (project.loading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const p = project.data;
  if (!p) {
    return (
      <EmptyState
        icon={FolderKanban}
        title="Project not found"
        description={project.error ?? "This project doesn't exist or you don't have access to it."}
        action={
          <Link
            href="/dashboard"
            className="inline-flex h-9 items-center rounded-lg border border-zinc-200 px-4 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
          >
            Back to projects
          </Link>
        }
      />
    );
  }

  const svcList = services.data ?? [];
  const envList = environments.data ?? [];

  return (
    <>
      <Link
        href="/dashboard"
        className="mb-4 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
      >
        <ChevronLeft className="h-4 w-4" /> Projects
      </Link>
      <div className="mb-6 flex flex-col gap-4 rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-sm sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800/80 dark:bg-zinc-900/50">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{p.name}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-zinc-500">
            <a
              href={`https://github.com/${p.githubOwner}/${p.githubRepository}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 hover:text-zinc-900 dark:hover:text-zinc-200"
            >
              <Github className="h-3.5 w-3.5" />
              {p.githubOwner}/{p.githubRepository}
            </a>
            <span className="flex items-center gap-1.5">
              <GitBranch className="h-3.5 w-3.5" />
              {p.githubBranch || "main"}
            </span>
          </div>
        </div>
        <Button onClick={() => setTab("deployments")}>
          <Rocket className="h-4 w-4" /> Deploy
        </Button>
      </div>

      <Tabs tabs={TABS} value={tab} onChange={setTab} className="mb-6" />

      {tab === "overview" && (
        <OverviewTab
          project={p}
          services={svcList}
          environments={envList}
          loading={services.loading || environments.loading}
          onNavigate={setTab}
        />
      )}
      {tab === "services" && (
        <ServicesTab
          projectId={id}
          repo={{ owner: p.githubOwner, repository: p.githubRepository, branch: p.githubBranch || "main" }}
          services={svcList}
          loading={services.loading}
          error={services.error}
          reload={services.reload}
        />
      )}
      {tab === "environments" && (
        <EnvironmentsTab
          projectId={id}
          branch={p.githubBranch || "main"}
          environments={envList}
          loading={environments.loading}
          error={environments.error}
          reload={environments.reload}
        />
      )}
      {tab === "deployments" && (
        <DeploymentsTab
          projectId={id}
          repo={{ owner: p.githubOwner, repository: p.githubRepository, branch: p.githubBranch || "main" }}
          services={svcList}
          environments={envList}
          onNavigate={setTab}
        />
      )}
      {tab === "activity" && (
        <Card className="p-5 sm:p-6">
          <AuditTimeline projectId={id} />
        </Card>
      )}
      {tab === "settings" && (
        <SettingsTab
          project={p}
          onUpdated={project.reload}
          onWebhookChanged={environments.reload}
          onNavigate={setTab}
        />
      )}
    </>
  );
}
