"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, GitBranch, Package, Rocket, RotateCcw, Square } from "lucide-react";
import { useFetch } from "@/lib/hooks";
import {
  createDeployment,
  getDeployment,
  listDeployments,
  rollbackDeployment,
  stopDeployment,
} from "@/lib/resources";
import { DEPLOYMENT_STATUSES, IN_PROGRESS_STATUSES, type ProjectTab, type Deployment, type Environment, type Service } from "@/lib/types";
import { getErrorMessage } from "@/lib/errors";
import { cn, formatDate, timeAgo } from "@/lib/utils";
import { StatusBadge, statusLabel } from "../StatusBadge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";
import { useToast } from "../ui/Toast";
import { LogViewer } from "./LogViewer";
import { CommitInfo, TriggerBadge, findPublicUrl } from "./deploymentMeta";
import { isRepoService, type RepoInfo } from "./ServicesTab";


const EMPTY_EVENTS: never[] = [];

function DeployModal({
  open,
  onClose,
  projectId,
  services,
  environments,
  onDeployed,
  onNavigate,
  repo,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  repo?: RepoInfo;
  services: Service[];
  environments: Environment[];
  onDeployed: (d: Deployment | null) => void;
  onNavigate: (tab: ProjectTab) => void;
}) {
  const toast = useToast();
  const [serviceId, setServiceId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [imageTag, setImageTag] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const svc = serviceId || services[0]?.id || "";
  const env = environmentId || environments[0]?.id || "";
  const ready = services.length > 0 && environments.length > 0;
  const selectedService = services.find((s) => s.id === svc);
  const repoBuild = isRepoService(selectedService);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!svc || !env) return;
    setSubmitting(true);
    try {
      const d = await createDeployment(projectId, {
        serviceId: svc,
        environmentId: env,
        imageTag: repoBuild ? undefined : imageTag.trim() || undefined,
      });
      toast.success("Deployment queued", `${services.find((s) => s.id === svc)?.name} → ${environments.find((x) => x.id === env)?.name}`);
      setImageTag("");
      onDeployed(d);
      onClose();
    } catch (err) {
      toast.error("Couldn't start deployment", getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New deployment"
      description="Deploy a service to an environment."
      footer={
        ready ? (
          <>
            <Button variant="outline" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" form="deploy-form" loading={submitting}>
              <Rocket className="h-4 w-4" /> Deploy
            </Button>
          </>
        ) : undefined
      }
    >
      {!ready ? (
        <div className="space-y-3 text-sm text-zinc-600 dark:text-zinc-400">
          <p>You need at least one service and one environment before deploying.</p>
          <div className="flex flex-wrap gap-2">
            {services.length === 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onClose();
                  onNavigate("services");
                }}
              >
                Create a service
              </Button>
            )}
            {environments.length === 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onClose();
                  onNavigate("environments");
                }}
              >
                Create an environment
              </Button>
            )}
          </div>
        </div>
      ) : (
        <form id="deploy-form" onSubmit={submit} className="space-y-4">
          <Select label="Service" value={svc} onChange={(e) => setServiceId(e.target.value)}>
            {services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {isRepoService(s) ? " — built from repo" : s.imageName ? ` — ${s.imageName}` : ""}
              </option>
            ))}
          </Select>
          <Select label="Environment" value={env} onChange={(e) => setEnvironmentId(e.target.value)}>
            {environments.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </Select>
          {repoBuild ? (
            <div className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/30 dark:text-zinc-400">
              <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500" />
              <p>
                A new image will be built from the latest commit on{" "}
                {repo ? (
                  <span className="font-mono text-zinc-900 dark:text-zinc-100">
                    {repo.owner}/{repo.repository}@{repo.branch}
                  </span>
                ) : (
                  "the project's branch"
                )}{" "}
                using <span className="font-mono">{selectedService?.dockerfilePath || "Dockerfile"}</span>.
              </p>
            </div>
          ) : (
            <Input
              label="Image tag"
              placeholder="latest"
              mono
              value={imageTag}
              onChange={(e) => setImageTag(e.target.value)}
              hint="Optional. Defaults to latest."
            />
          )}
        </form>
      )}
    </Modal>
  );
}

function DeploymentDetail({
  projectId,
  deploymentId,
  onBack,
  onChanged,
  onSelect,
}: {
  projectId: string;
  deploymentId: string;
  onBack: () => void;
  onChanged: () => void;
  onSelect: (id: string) => void;
}) {
  const toast = useToast();
  const dep = useFetch(`deployment:${deploymentId}`, () => getDeployment(projectId, deploymentId));
  const [action, setAction] = useState<"rollback" | "stop" | null>(null);
  const [busy, setBusy] = useState(false);
  const d = dep.data;
  const live = d ? IN_PROGRESS_STATUSES.includes(d.status) : false;
  const { reload } = dep;

  useEffect(() => {
    if (!live) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [live, reload]);

  // When the deployment leaves an in-progress state, refresh the list.
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) onChanged();
    wasLive.current = live;
  }, [live, onChanged]);

  async function run() {
    if (!action || !d) return;
    setBusy(true);
    try {
      if (action === "stop") {
        await stopDeployment(projectId, d.id);
        toast.success("Deployment stopped");
      } else {
        const nd = await rollbackDeployment(projectId, d.id);
        toast.success("Rollback started");
        if (nd?.id && nd.id !== d.id) onSelect(nd.id);
      }
      setAction(null);
      reload();
      onChanged();
    } catch (err) {
      toast.error(action === "stop" ? "Couldn't stop deployment" : "Couldn't roll back", getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (dep.loading) {
    return (
      <Card className="space-y-4 p-5">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-80 w-full" />
      </Card>
    );
  }

  if (!d) {
    return (
      <Card className="p-5">
        <Button variant="ghost" size="sm" onClick={onBack} className="-ml-2 mb-3 xl:hidden">
          <ChevronLeft className="h-4 w-4" /> Back
        </Button>
        <p className="text-sm text-zinc-500">{dep.error ?? "Deployment not found."}</p>
      </Card>
    );
  }

  const canStop = live || d.status === "RUNNING";
  const publicUrl = d.status === "RUNNING" ? findPublicUrl(d.events) : null;
  const canRollback = !live && ["RUNNING", "FAILED", "STOPPED"].includes(d.status);

  return (
    <Card className="p-5">
      <Button variant="ghost" size="sm" onClick={onBack} className="-ml-2 mb-3 xl:hidden">
        <ChevronLeft className="h-4 w-4" /> All deployments
      </Button>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">{d.service?.name ?? "Service"}</h3>
            <span className="text-zinc-400">→</span>
            <span className="font-medium">{d.environment?.name ?? "Environment"}</span>
            <StatusBadge status={d.status} />
            <TriggerBadge trigger={d.trigger} />
          </div>
          <CommitInfo deployment={d} className="mt-2" />
          <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-zinc-500">
            <div>
              <dt className="inline">ID </dt>
              <dd className="inline font-mono">{d.id.slice(0, 8)}</dd>
            </div>
            <div>
              <dt className="inline">Image </dt>
              <dd className="inline break-all font-mono">
                {d.imageTag || (d.status === "QUEUED" || d.status === "BUILDING" ? "pending build" : "latest")}
              </dd>
            </div>
            <div>
              <dt className="inline">Created </dt>
              <dd className="inline">{formatDate(d.createdAt)}</dd>
            </div>
            {d.rolledBackFromId && (
              <div>
                <dt className="inline">Rollback of </dt>
                <dd className="inline font-mono">{d.rolledBackFromId.slice(0, 8)}</dd>
              </div>
            )}
          </dl>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {publicUrl && (
            <a
              href={publicUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white shadow-sm hover:bg-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2"
            >
              <ExternalLink className="h-3.5 w-3.5" /> Visit
            </a>
          )}
          <Button variant="outline" size="sm" disabled={!canRollback} onClick={() => setAction("rollback")}>
            <RotateCcw className="h-3.5 w-3.5" /> Rollback
          </Button>
          <Button variant="outline" size="sm" disabled={!canStop} onClick={() => setAction("stop")}>
            <Square className="h-3.5 w-3.5" /> Stop
          </Button>
        </div>
      </div>

      <div className="mt-5">
        <LogViewer
          key={d.id}
          projectId={projectId}
          deploymentId={d.id}
          initialEvents={d.events ?? EMPTY_EVENTS}
          live={live}
          onSignal={reload}
        />
      </div>

      <ConfirmDialog
        open={action !== null}
        onClose={() => setAction(null)}
        onConfirm={run}
        loading={busy}
        destructive={action === "stop"}
        title={action === "stop" ? "Stop this deployment?" : "Roll back this deployment?"}
        description={
          action === "stop"
            ? "The running containers for this deployment will be stopped."
            : "A new deployment will be created using the previous configuration."
        }
        confirmLabel={action === "stop" ? "Stop deployment" : "Roll back"}
      />
    </Card>
  );
}

export function DeploymentsTab({
  projectId,
  repo,
  services,
  environments,
  onNavigate,
}: {
  projectId: string;
  repo?: RepoInfo;
  services: Service[];
  environments: Environment[];
  onNavigate: (tab: ProjectTab) => void;
}) {
  const [filters, setFilters] = useState({ serviceId: "", environmentId: "", status: "" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);

  const key = `deployments:${projectId}:${filters.serviceId}:${filters.environmentId}:${filters.status}`;
  const list = useFetch(key, () => listDeployments(projectId, filters));
  const deployments = list.data ?? [];
  const anyLive = deployments.some((d) => IN_PROGRESS_STATUSES.includes(d.status));
  const { reload } = list;

  useEffect(() => {
    if (!anyLive) return;
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, [anyLive, reload]);

  const setFilter = (k: keyof typeof filters) => (e: React.ChangeEvent<HTMLSelectElement>) =>
    setFilters((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:w-auto">
          <Select aria-label="Filter by service" value={filters.serviceId} onChange={setFilter("serviceId")}>
            <option value="">All services</option>
            {services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
          <Select aria-label="Filter by environment" value={filters.environmentId} onChange={setFilter("environmentId")}>
            <option value="">All environments</option>
            {environments.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </Select>
          <Select aria-label="Filter by status" value={filters.status} onChange={setFilter("status")}>
            <option value="">All statuses</option>
            {DEPLOYMENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </Select>
        </div>
        <Button onClick={() => setDeployOpen(true)}>
          <Rocket className="h-4 w-4" /> Deploy
        </Button>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className={cn(selectedId && "hidden xl:block")}>
          {list.loading ? (
            <Card className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="space-y-2 p-4">
                  <Skeleton className="h-5 w-1/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              ))}
            </Card>
          ) : list.error && !list.data ? (
            <EmptyState
              icon={Rocket}
              title="Couldn't load deployments"
              description={list.error}
              action={
                <Button variant="outline" onClick={reload}>
                  Retry
                </Button>
              }
            />
          ) : deployments.length === 0 ? (
            <EmptyState
              icon={Rocket}
              title={filters.serviceId || filters.environmentId || filters.status ? "No matching deployments" : "No deployments yet"}
              description="Deploy a service to an environment to see it here."
              action={
                <Button onClick={() => setDeployOpen(true)}>
                  <Rocket className="h-4 w-4" /> Deploy
                </Button>
              }
            />
          ) : (
            <Card className="divide-y divide-zinc-200 overflow-hidden dark:divide-zinc-800">
              {deployments.map((d) => {
                const active = d.id === selectedId;
                const url = d.status === "RUNNING" ? findPublicUrl(d.events) : null;
                return (
                  <div
                    key={d.id}
                    className={cn(
                      "relative flex w-full items-center gap-3 px-4 py-3 transition-colors",
                      active ? "bg-indigo-50/70 dark:bg-indigo-500/10" : "hover:bg-zinc-50 dark:hover:bg-zinc-900/60",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(d.id)}
                      aria-label={`View deployment ${d.id.slice(0, 8)}`}
                      className="absolute inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
                    />
                    <div className="pointer-events-none relative min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge status={d.status} />
                        <TriggerBadge trigger={d.trigger} />
                        <span className="truncate text-sm font-medium">{d.service?.name ?? "service"}</span>
                        <span className="truncate text-sm text-zinc-500">→ {d.environment?.name ?? "env"}</span>
                      </div>
                      <CommitInfo deployment={d} className="mt-1" />
                      <p className="mt-1 flex min-w-0 items-center gap-1 truncate font-mono text-xs text-zinc-500">
                        <span>{d.id.slice(0, 8)}</span>
                        <span>·</span>
                        {d.imageTag ? (
                          <span className="flex min-w-0 items-center gap-1" title={d.imageTag}>
                            <Package className="h-3 w-3 shrink-0" />
                            <span className="truncate">{d.imageTag}</span>
                          </span>
                        ) : (
                          <span>{d.status === "QUEUED" || d.status === "BUILDING" ? "building…" : "latest"}</span>
                        )}
                        <span>·</span>
                        <span className="shrink-0">{timeAgo(d.createdAt)}</span>
                      </p>
                    </div>
                    {url && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="relative inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-xs font-medium hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950 dark:hover:bg-zinc-900"
                      >
                        <ExternalLink className="h-3 w-3" /> Visit
                      </a>
                    )}
                    <ChevronRight className="pointer-events-none relative h-4 w-4 shrink-0 text-zinc-400" />
                  </div>
                );
              })}
            </Card>
          )}
        </div>

        <div className={cn(!selectedId && "hidden xl:block")}>
          {selectedId ? (
            <DeploymentDetail
              key={selectedId}
              projectId={projectId}
              deploymentId={selectedId}
              onBack={() => setSelectedId(null)}
              onChanged={reload}
              onSelect={setSelectedId}
            />
          ) : (
            <div className="flex h-full min-h-64 items-center justify-center rounded-xl border border-dashed border-zinc-300 p-8 text-center text-sm text-zinc-500 dark:border-zinc-800">
              Select a deployment to view its logs.
            </div>
          )}
        </div>
      </div>

      <DeployModal
        open={deployOpen}
        onClose={() => setDeployOpen(false)}
        projectId={projectId}
        repo={repo}
        services={services}
        environments={environments}
        onNavigate={onNavigate}
        onDeployed={(d) => {
          reload();
          if (d?.id) setSelectedId(d.id);
        }}
      />
    </div>
  );
}
