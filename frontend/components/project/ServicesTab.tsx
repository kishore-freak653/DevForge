"use client";

import { useState, type FormEvent } from "react";
import { Box, ChevronDown, Container, GitBranch, Globe, HeartPulse, Layers, Link2, Pencil, Plus, Trash2, X } from "lucide-react";
import { Github } from "../GithubIcon";
import { useFetch } from "@/lib/hooks";
import {
  addDependency,
  createService,
  deleteService,
  listDependencies,
  removeDependency,
  updateService,
  type ServiceInput,
} from "@/lib/resources";
import type { Service, ServiceDependency, ServiceSourceType } from "@/lib/types";
import { getErrorMessage, getFormErrors } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Drawer } from "../ui/Drawer";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { SkeletonCard } from "../ui/Skeleton";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { useToast } from "../ui/Toast";
import { DependencyGraph } from "./DependencyGraph";

const STRATEGIES = ["ROLLING", "RECREATE", "BLUE_GREEN"];

type DepMap = Record<string, ServiceDependency[]>;

async function loadAllDependencies(projectId: string, services: Service[]): Promise<DepMap> {
  const entries = await Promise.all(
    services.map(async (s) => {
      try {
        return [s.id, await listDependencies(projectId, s.id)] as const;
      } catch {
        return [s.id, [] as ServiceDependency[]] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

// RFC 1123-style hostname: dot-separated labels of a-z, 0-9 and '-', not starting/ending with '-'.
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RELATIVE_PATH_RE = /^\/|(^|\/)\.\.(\/|$)/;

export interface RepoInfo {
  owner: string;
  repository: string;
  branch: string;
}

export function isRepoService(s?: Pick<Service, "sourceType"> | null) {
  return s?.sourceType === "REPO";
}

interface FormState {
  name: string;
  sourceType: ServiceSourceType;
  imageName: string;
  dockerfilePath: string;
  buildContext: string;
  buildArgs: string;
  healthCheckPath: string;
  domain: string;
  containerPort: string;
  replicas: string;
  deploymentStrategy: string;
  healthCheckEnabled: boolean;
}

function toForm(s?: Service | null): FormState {
  return {
    name: s?.name ?? "",
    sourceType: isRepoService(s) ? "REPO" : "IMAGE",
    imageName: s?.imageName ?? "",
    dockerfilePath: s?.dockerfilePath || "Dockerfile",
    buildContext: s?.buildContext || ".",
    buildArgs: JSON.stringify(s?.buildArgs ?? {}, null, 2),
    healthCheckPath: s?.healthCheckPath || "/",
    domain: s?.domain ?? "",
    containerPort: s?.containerPort != null ? String(s.containerPort) : "",
    replicas: String(s?.replicas ?? 1),
    deploymentStrategy: s?.deploymentStrategy ?? "ROLLING",
    healthCheckEnabled: s?.healthCheckEnabled ?? true,
  };
}

const SERVICE_FIELDS = [
  "name",
  "imageName",
  "dockerfilePath",
  "buildContext",
  "buildArgs",
  "containerPort",
  "replicas",
  "healthCheckPath",
  "domain",
] as const;

function ServiceDrawer({
  open,
  onClose,
  projectId,
  service,
  services,
  dependencies,
  onSaved,
  onDepsChanged,
  repo,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  repo?: RepoInfo;
  service: Service | null;
  services: Service[];
  dependencies: ServiceDependency[];
  onSaved: () => void;
  onDepsChanged: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState<FormState>(() => toForm(service));
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [saving, setSaving] = useState(false);
  const [depToAdd, setDepToAdd] = useState("");
  const [depBusy, setDepBusy] = useState(false);
  const isEdit = Boolean(service);
  const [advancedOpen, setAdvancedOpen] = useState(
    () => Boolean(service?.domain) || Boolean(service?.healthCheckPath && service.healthCheckPath !== "/"),
  );

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    const errs: typeof errors = {};
    if (!form.name.trim()) errs.name = "Name is required";
    const port = form.containerPort.trim() ? Number(form.containerPort) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
      errs.containerPort = "Port must be an integer between 1 and 65535";
    const replicas = Number(form.replicas);
    if (!Number.isInteger(replicas) || replicas < 0 || replicas > 100) errs.replicas = "Replicas must be 0–100";
    const isRepo = form.sourceType === "REPO";
    const dockerfilePath = form.dockerfilePath.trim() || "Dockerfile";
    const buildContext = form.buildContext.trim() || ".";
    if (isRepo && RELATIVE_PATH_RE.test(dockerfilePath)) errs.dockerfilePath = "Use a path relative to the repo root";
    if (isRepo && RELATIVE_PATH_RE.test(buildContext)) errs.buildContext = "Use a path relative to the repo root";
    const buildArgs: Record<string, string> = {};
    if (isRepo) {
      try {
        const parsed: unknown = JSON.parse(form.buildArgs || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          errs.buildArgs = "Build arguments must be a JSON object of string values";
        } else {
          const entries = Object.entries(parsed);
          if (entries.length > 32) errs.buildArgs = "Use no more than 32 build arguments";
          for (const [key, value] of entries) {
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
              errs.buildArgs = "Build argument names must use letters, numbers, and underscores";
              break;
            }
            if (/(secret|password|token|credential|private|passphrase|(?:api|access)[_-]?key|auth)/i.test(key)) {
              errs.buildArgs = "Build argument names must not identify secrets; use runtime environment variables for secrets";
              break;
            }
            if (typeof value !== "string" || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
              errs.buildArgs = "Build argument values must be safe strings of 4096 characters or fewer";
              break;
            }
            buildArgs[key] = value;
          }
        }
      } catch {
        errs.buildArgs = "Enter build arguments as a valid JSON object";
      }
    }
    const healthCheckPath = form.healthCheckPath.trim() || "/";
    if (!healthCheckPath.startsWith("/")) errs.healthCheckPath = "Path must start with /";
    else if (/\s/.test(healthCheckPath)) errs.healthCheckPath = "Path can't contain spaces";
    const domain = form.domain.trim().toLowerCase().replace(/\.$/, "");
    if (domain && !HOSTNAME_RE.test(domain)) errs.domain = "Enter a valid hostname, e.g. api.example.com";
    setErrors(errs);
    if (Object.keys(errs).length) {
      if (errs.healthCheckPath || errs.domain) setAdvancedOpen(true);
      return;
    }

    const payload: ServiceInput = {
      name: form.name.trim(),
      sourceType: form.sourceType,
      ...(isRepo ? { dockerfilePath, buildContext } : { imageName: form.imageName.trim() || undefined }),
      ...(isRepo ? { buildArgs } : {}),
      healthCheckPath,
      domain: domain || null,
      containerPort: port,
      replicas,
      deploymentStrategy: form.deploymentStrategy,
      healthCheckEnabled: form.healthCheckEnabled,
    };
    setSaving(true);
    try {
      if (service) await updateService(projectId, service.id, payload);
      else await createService(projectId, payload);
      toast.success(isEdit ? "Service updated" : "Service created", payload.name);
      onSaved();
      onClose();
    } catch (err) {
      const { fieldErrors, message } = getFormErrors(err, SERVICE_FIELDS);
      // Legacy backends report a taken domain as a plain 409 message; surface it on the field too.
      if (!fieldErrors.domain && message && /domain/i.test(message)) fieldErrors.domain = message;
      setErrors(fieldErrors);
      if (fieldErrors.healthCheckPath || fieldErrors.domain) setAdvancedOpen(true);
      if (message) toast.error(isEdit ? "Couldn't update service" : "Couldn't create service", message);
    } finally {
      setSaving(false);
    }
  }

  async function addDep() {
    if (!service || !depToAdd) return;
    setDepBusy(true);
    try {
      await addDependency(projectId, service.id, depToAdd);
      setDepToAdd("");
      onDepsChanged();
    } catch (err) {
      toast.error("Couldn't add dependency", getErrorMessage(err));
    } finally {
      setDepBusy(false);
    }
  }

  async function removeDep(depId: string) {
    if (!service) return;
    setDepBusy(true);
    try {
      await removeDependency(projectId, service.id, depId);
      onDepsChanged();
    } catch (err) {
      toast.error("Couldn't remove dependency", getErrorMessage(err));
    } finally {
      setDepBusy(false);
    }
  }

  const existing = new Set(dependencies.map((d) => d.dependsOnServiceId));
  const candidates = services.filter((s) => s.id !== service?.id && !existing.has(s.id));

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={isEdit ? `Edit ${service?.name}` : "New service"}
      description={isEdit ? "Update the service configuration." : "Define a containerised service for this project."}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="service-form" loading={saving}>
            {isEdit ? "Save changes" : "Create service"}
          </Button>
        </>
      }
    >
      <form id="service-form" onSubmit={submit} noValidate className="space-y-4">
        <Input label="Name" placeholder="api" value={form.name} onChange={(e) => set("name", e.target.value)} error={errors.name} />
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Source</p>
          <SegmentedControl<ServiceSourceType>
            label="Service source"
            value={form.sourceType}
            onChange={(v) => set("sourceType", v)}
            options={[
              { value: "IMAGE", label: "Docker image", icon: Container },
              { value: "REPO", label: "GitHub repo", icon: Github },
            ]}
          />
        </div>
        {form.sourceType === "IMAGE" ? (
          <Input
            label="Image"
            placeholder="ghcr.io/acme/api"
            mono
            value={form.imageName}
            onChange={(e) => set("imageName", e.target.value)}
            error={errors.imageName}
            hint="Container image name, without tag."
          />
        ) : (
          <div className="space-y-4 rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 dark:border-zinc-800 dark:bg-zinc-900/30">
            <p className="flex items-start gap-2 text-xs text-zinc-600 dark:text-zinc-400">
              <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500" />
              <span>
                Builds a Docker image from{" "}
                {repo ? (
                  <>
                    <span className="font-mono text-zinc-900 dark:text-zinc-100">
                      {repo.owner}/{repo.repository}
                    </span>{" "}
                    on branch <span className="font-mono text-zinc-900 dark:text-zinc-100">{repo.branch}</span>
                  </>
                ) : (
                  "the project's repository and branch"
                )}{" "}
                on each deployment. Change the repo or branch in project Settings.
              </span>
            </p>
            <div className="grid grid-cols-2 gap-4">
              <Input
                label="Dockerfile path"
                placeholder="Dockerfile"
                mono
                value={form.dockerfilePath}
                onChange={(e) => set("dockerfilePath", e.target.value)}
                error={errors.dockerfilePath}
              />
              <Input
                label="Build context"
                placeholder="."
                mono
                value={form.buildContext}
                onChange={(e) => set("buildContext", e.target.value)}
                error={errors.buildContext}
              />
            </div>
            <p className="text-xs text-zinc-500">Paths are relative to the repository root.</p>
            <Textarea
              label="Docker build arguments (JSON)"
              value={form.buildArgs}
              onChange={(e) => set("buildArgs", e.target.value)}
              error={errors.buildArgs}
              hint="Public build-time values only. Build arguments may be retained in image metadata; never put secrets here. Use environment variables for runtime secrets."
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
        )}
        <div className="grid grid-cols-2 gap-4">
          <Input
            label="Container port"
            placeholder="8080"
            inputMode="numeric"
            mono
            value={form.containerPort}
            onChange={(e) => set("containerPort", e.target.value.replace(/[^0-9]/g, ""))}
            error={errors.containerPort}
          />
          <Input
            label="Replicas"
            type="number"
            min={0}
            max={100}
            value={form.replicas}
            onChange={(e) => set("replicas", e.target.value)}
            error={errors.replicas}
          />
        </div>
        <Select
          label="Deployment strategy"
          value={form.deploymentStrategy}
          onChange={(e) => set("deploymentStrategy", e.target.value)}
        >
          {[...new Set([...STRATEGIES, form.deploymentStrategy])].map((s) => (
            <option key={s} value={s}>
              {s.replace("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
            </option>
          ))}
        </Select>
        <div className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
          <div>
            <p className="text-sm font-medium">Health checks</p>
            <p className="text-xs text-zinc-500">Wait for the service to report healthy before routing traffic.</p>
          </div>
          <Switch
            checked={form.healthCheckEnabled}
            onChange={(v) => set("healthCheckEnabled", v)}
            label="Health checks"
          />
        </div>

        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800">
          <button
            type="button"
            onClick={() => setAdvancedOpen((o) => !o)}
            aria-expanded={advancedOpen}
            className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
          >
            Advanced
            <ChevronDown className={cn("h-4 w-4 text-zinc-400 transition-transform", advancedOpen && "rotate-180")} />
          </button>
          {advancedOpen && (
            <div className="space-y-4 border-t border-zinc-200 px-3 py-3 dark:border-zinc-800">
              <Input
                label="Health check path"
                placeholder="/"
                mono
                value={form.healthCheckPath}
                onChange={(e) => set("healthCheckPath", e.target.value)}
                error={errors.healthCheckPath}
                hint="HTTP path polled until the service responds successfully."
              />
              <Input
                label="Custom domain"
                placeholder="api.example.com"
                mono
                autoCapitalize="none"
                spellCheck={false}
                value={form.domain}
                onChange={(e) => set("domain", e.target.value.toLowerCase())}
                error={errors.domain}
                hint="Optional. Point the domain's DNS at your DevForge host. Leave empty to remove it."
              />
            </div>
          )}
        </div>
      </form>

      {isEdit && (
        <div className="mt-8 border-t border-zinc-200 pt-6 dark:border-zinc-800">
          <h3 className="text-sm font-semibold">Dependencies</h3>
          <p className="mt-1 text-xs text-zinc-500">Services that must be running before {service?.name} starts.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {dependencies.length === 0 && <p className="text-sm text-zinc-500">No dependencies.</p>}
            {dependencies.map((d) => (
              <span
                key={d.dependsOnServiceId}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 py-1 pl-2 pr-1 text-xs font-medium dark:border-zinc-800 dark:bg-zinc-900"
              >
                <Link2 className="h-3 w-3 text-indigo-500" />
                {d.dependsOnService?.name ?? services.find((s) => s.id === d.dependsOnServiceId)?.name ?? "service"}
                <button
                  type="button"
                  disabled={depBusy}
                  onClick={() => removeDep(d.dependsOnServiceId)}
                  aria-label="Remove dependency"
                  className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
          {candidates.length > 0 && (
            <div className="mt-4 flex items-end gap-2">
              <div className="flex-1">
                <Select aria-label="Add dependency" value={depToAdd} onChange={(e) => setDepToAdd(e.target.value)}>
                  <option value="">Add a dependency…</option>
                  {candidates.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="secondary" onClick={addDep} disabled={!depToAdd} loading={depBusy}>
                Add
              </Button>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

function ServiceCard({
  service,
  deps,
  projectId,
  onEdit,
  onDelete,
  onChanged,
}: {
  service: Service;
  deps: ServiceDependency[];
  projectId: string;
  onEdit: () => void;
  onDelete: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [health, setHealth] = useState<boolean | null>(null);
  const [toggling, setToggling] = useState(false);
  const healthValue = health ?? service.healthCheckEnabled;
  const repoBased = isRepoService(service);

  async function toggleHealth(v: boolean) {
    setHealth(v);
    setToggling(true);
    try {
      await updateService(projectId, service.id, { healthCheckEnabled: v });
      onChanged();
    } catch (err) {
      setHealth(null);
      toast.error("Couldn't update health check", getErrorMessage(err));
    } finally {
      setToggling(false);
    }
  }

  return (
    <Card className="flex flex-col">
      <div className="flex items-start justify-between gap-3 p-5 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900">
            <Box className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="truncate font-medium">{service.name}</h3>
              {repoBased ? (
                <Badge tone="violet" className="px-1.5 text-[10px]" title="Built from the project's GitHub repository">
                  <Github className="h-3 w-3" /> Repo
                </Badge>
              ) : (
                <Badge tone="blue" className="px-1.5 text-[10px]" title="Deployed from a Docker image">
                  <Container className="h-3 w-3" /> Image
                </Badge>
              )}
            </div>
            <p className="truncate font-mono text-xs text-zinc-500">
              {repoBased
                ? `${service.dockerfilePath || "Dockerfile"} · ${service.buildContext || "."}`
                : service.imageName || "no image"}
            </p>
          </div>
        </div>
        <div className="flex shrink-0">
          <Button variant="ghost" size="icon" onClick={onEdit} aria-label={`Edit ${service.name}`}>
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="icon" onClick={onDelete} aria-label={`Delete ${service.name}`}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-3 gap-2 px-5 text-xs">
        <div>
          <dt className="text-zinc-500">Port</dt>
          <dd className="mt-0.5 font-mono font-medium">{service.containerPort ?? "—"}</dd>
        </div>
        <div>
          <dt className="text-zinc-500">Replicas</dt>
          <dd className="mt-0.5 font-mono font-medium">{service.replicas}</dd>
        </div>
        <div>
          <dt className="text-zinc-500">Strategy</dt>
          <dd className="mt-0.5">
            <Badge tone="indigo" className="px-1.5 text-[10px]">
              {service.deploymentStrategy}
            </Badge>
          </dd>
        </div>
      </dl>
      {service.domain && (
        <div className="mt-3 flex min-w-0 items-center gap-1.5 px-5 text-xs">
          <Globe className="h-3 w-3 shrink-0 text-zinc-500" />
          <a
            href={`https://${service.domain}`}
            target="_blank"
            rel="noreferrer"
            className="truncate font-mono text-indigo-600 hover:underline dark:text-indigo-400"
          >
            {service.domain}
          </a>
        </div>
      )}
      {deps.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 px-5 text-xs text-zinc-500">
          <Link2 className="h-3 w-3" /> depends on
          {deps.map((d) => (
            <Badge key={d.dependsOnServiceId} className="px-1.5 text-[10px]">
              {d.dependsOnService?.name ?? "service"}
            </Badge>
          ))}
        </div>
      )}
      <div className="mt-auto flex items-center justify-between mt-4 border-t border-zinc-200 px-5 py-3 dark:border-zinc-800">
        <span className="flex items-center gap-1.5 text-xs text-zinc-500">
          <HeartPulse className={healthValue ? "h-3.5 w-3.5 text-emerald-500" : "h-3.5 w-3.5"} />
          Health check
        </span>
        <Switch
          size="sm"
          checked={healthValue}
          disabled={toggling}
          onChange={toggleHealth}
          label={`Health check for ${service.name}`}
        />
      </div>
    </Card>
  );
}

export function ServicesTab({
  projectId,
  repo,
  services,
  loading,
  error,
  reload,
}: {
  projectId: string;
  repo?: RepoInfo;
  services: Service[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}) {
  const toast = useToast();
  const depKey = loading ? null : `deps:${projectId}:${services.map((s) => s.id).join(",")}`;
  const deps = useFetch(depKey, () => loadAllDependencies(projectId, services));
  const depMap = deps.data ?? {};

  const [drawer, setDrawer] = useState<{ open: boolean; service: Service | null; nonce: number }>({
    open: false,
    service: null,
    nonce: 0,
  });
  const [toDelete, setToDelete] = useState<Service | null>(null);
  const [deleting, setDeleting] = useState(false);

  const openDrawer = (service: Service | null) => setDrawer((d) => ({ open: true, service, nonce: d.nonce + 1 }));
  const closeDrawer = () => setDrawer((d) => ({ ...d, open: false }));

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deleteService(projectId, toDelete.id);
      toast.success("Service deleted", toDelete.name);
      setToDelete(null);
      reload();
    } catch (err) {
      toast.error("Couldn't delete service", getErrorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <SkeletonCard key={i} />
        ))}
      </div>
    );
  }

  // Keep drawer's service in sync with latest data after reloads.
  const drawerService = drawer.service ? (services.find((s) => s.id === drawer.service?.id) ?? drawer.service) : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-zinc-500">
          {services.length} service{services.length === 1 ? "" : "s"}
        </p>
        <Button onClick={() => openDrawer(null)}>
          <Plus className="h-4 w-4" /> New service
        </Button>
      </div>

      {error && !services.length ? (
        <EmptyState
          icon={Layers}
          title="Couldn't load services"
          description={error}
          action={
            <Button variant="outline" onClick={reload}>
              Retry
            </Button>
          }
        />
      ) : services.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="No services yet"
          description="Services are the containers that make up your application — an API, a worker, a database."
          action={
            <Button onClick={() => openDrawer(null)}>
              <Plus className="h-4 w-4" /> New service
            </Button>
          }
        />
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {services.map((s) => (
              <ServiceCard
                key={s.id}
                service={s}
                deps={depMap[s.id] ?? []}
                projectId={projectId}
                onEdit={() => openDrawer(s)}
                onDelete={() => setToDelete(s)}
                onChanged={reload}
              />
            ))}
          </div>
          {services.length > 1 && (
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Dependency graph</CardTitle>
                  <p className="mt-1 text-xs text-zinc-500">Arrows point from a dependency to the service that needs it.</p>
                </div>
              </CardHeader>
              <CardContent>
                <DependencyGraph services={services} dependencies={depMap} />
              </CardContent>
            </Card>
          )}
        </>
      )}

      <ServiceDrawer
        key={`${drawer.nonce}`}
        open={drawer.open}
        onClose={closeDrawer}
        projectId={projectId}
        repo={repo}
        service={drawerService}
        services={services}
        dependencies={drawerService ? (depMap[drawerService.id] ?? []) : []}
        onSaved={reload}
        onDepsChanged={deps.reload}
      />

      <ConfirmDialog
        open={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        onConfirm={confirmDelete}
        loading={deleting}
        title={`Delete ${toDelete?.name ?? "service"}?`}
        description="The service and its deployment history will be permanently removed."
        confirmLabel="Delete service"
      />
    </div>
  );
}
