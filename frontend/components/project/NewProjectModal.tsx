"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { Lock, Search } from "lucide-react";
import { Github } from "@/components/GithubIcon";
import { useFetch } from "@/lib/hooks";
import { createProject, getGithubStatus, listGithubBranches, listGithubRepos } from "@/lib/resources";
import type { GithubRepo, Project } from "@/lib/types";
import { getFormErrors } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";
import { Textarea } from "../ui/Textarea";
import { useToast } from "../ui/Toast";

const NAME_RE = /^[A-Za-z0-9._-]+$/;

function RepoPicker({
  selected,
  onSelect,
}: {
  selected: GithubRepo | null;
  onSelect: (repo: GithubRepo) => void;
}) {
  const [query, setQuery] = useState("");
  const { data: repos, loading, error, reload } = useFetch("github-repos", listGithubRepos);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((r) => !q || r.fullName.toLowerCase().includes(q));
  }, [repos, query]);

  return (
    <div className="space-y-2">
      <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">Repository</label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search repositories…"
          aria-label="Search repositories"
          className="h-9 w-full rounded-lg border border-zinc-200 bg-white pl-9 pr-3 text-sm placeholder:text-zinc-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 dark:border-zinc-800 dark:bg-zinc-900/60"
        />
      </div>
      <div className="max-h-56 overflow-y-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
        {loading ? (
          <div className="space-y-2 p-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        ) : error ? (
          <div className="p-4 text-center text-sm text-zinc-500">
            {error}{" "}
            <button type="button" onClick={reload} className="text-indigo-500 hover:underline">
              Retry
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="p-4 text-center text-sm text-zinc-500">No repositories found.</p>
        ) : (
          <ul role="listbox" aria-label="Repositories">
            {filtered.map((r) => {
              const active = selected?.fullName === r.fullName;
              return (
                <li key={r.fullName}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => onSelect(r)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors focus-visible:bg-zinc-100 focus-visible:outline-none dark:focus-visible:bg-zinc-800",
                      active
                        ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-900",
                    )}
                  >
                    <Github className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    <span className="truncate font-mono text-xs sm:text-sm">{r.fullName}</span>
                    {r.private && <Lock className="ml-auto h-3 w-3 shrink-0 text-zinc-400" aria-label="Private" />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function BranchSelect({
  repo,
  value,
  onChange,
}: {
  repo: GithubRepo;
  value: string;
  onChange: (v: string) => void;
}) {
  const { data: branches, loading } = useFetch(`branches:${repo.fullName}`, () =>
    listGithubBranches(repo.owner, repo.name),
  );
  const names = branches?.map((b) => b.name) ?? [];
  if (value && !names.includes(value)) names.unshift(value);
  return (
    <Select label="Branch" value={value} onChange={(e) => onChange(e.target.value)} disabled={loading}>
      {loading && <option value={value}>{value || "Loading…"}</option>}
      {!loading &&
        names.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
    </Select>
  );
}

interface FormState {
  name: string;
  description: string;
  owner: string;
  repo: string;
  branch: string;
}

const EMPTY: FormState = { name: "", description: "", owner: "", repo: "", branch: "main" };

/** API field paths (backend/API.md) -> this form's field names. */
const PROJECT_FIELD_ALIASES = { githubOwner: "owner", githubRepository: "repo", githubBranch: "branch" } as const;

export function NewProjectModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (project: Project | null) => void;
}) {
  const toast = useToast();
  const { data: gh, loading: ghLoading } = useFetch(open ? "github-status" : null, getGithubStatus);
  const [mode, setMode] = useState<"github" | "manual">("github");
  const [form, setForm] = useState<FormState>(EMPTY);
  const [selectedRepo, setSelectedRepo] = useState<GithubRepo | null>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [submitting, setSubmitting] = useState(false);

  const useGithub = Boolean(gh?.connected) && mode === "github";

  const set = (k: keyof FormState, v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  };

  function close() {
    setForm(EMPTY);
    setSelectedRepo(null);
    setErrors({});
    onClose();
  }

  function pickRepo(r: GithubRepo) {
    setSelectedRepo(r);
    setForm((f) => ({
      ...f,
      owner: r.owner,
      repo: r.name,
      branch: r.defaultBranch || "main",
      name: f.name || r.name,
    }));
    setErrors({});
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const errs: typeof errors = {};
    if (!form.name.trim()) errs.name = "Project name is required";
    if (!form.owner.trim()) errs.owner = useGithub ? "Select a repository" : "Owner is required";
    else if (!NAME_RE.test(form.owner.trim())) errs.owner = "Invalid owner";
    if (!form.repo.trim()) errs.repo = "Repository is required";
    else if (!NAME_RE.test(form.repo.trim())) errs.repo = "Invalid repository name";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setSubmitting(true);
    try {
      const project = await createProject({
        name: form.name.trim(),
        description: form.description.trim() || undefined,
        githubOwner: form.owner.trim(),
        githubRepository: form.repo.trim(),
        githubBranch: form.branch.trim() || undefined,
      });
      toast.success("Project created", form.name.trim());
      onCreated(project);
      close();
    } catch (err) {
      const { fieldErrors, message } = getFormErrors<keyof FormState>(
        err,
        ["name", "description", "owner", "repo", "branch"],
        PROJECT_FIELD_ALIASES,
      );
      setErrors(fieldErrors);
      if (message) toast.error("Couldn't create project", message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      title="New project"
      description="Connect a GitHub repository to start deploying."
      footer={
        <>
          <Button variant="outline" onClick={close} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form="new-project-form" loading={submitting}>
            Create project
          </Button>
        </>
      }
    >
      <form id="new-project-form" onSubmit={submit} noValidate className="space-y-4">
        {ghLoading ? (
          <Skeleton className="h-9 w-full" />
        ) : gh?.connected ? (
          <div className="flex rounded-lg border border-zinc-200 p-0.5 text-sm dark:border-zinc-800">
            {(["github", "manual"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  "flex-1 rounded-md px-3 py-1.5 font-medium transition-colors",
                  mode === m
                    ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200",
                )}
              >
                {m === "github" ? `Import from GitHub (@${gh.githubUsername ?? "you"})` : "Enter manually"}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-start gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm dark:border-zinc-800 dark:bg-zinc-900/60">
            <Github className="mt-0.5 h-4 w-4 shrink-0 text-zinc-500" />
            <p className="text-zinc-600 dark:text-zinc-400">
              <Link href="/settings" className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">
                Connect GitHub
              </Link>{" "}
              to pick repositories and branches directly. Or enter them manually below.
            </p>
          </div>
        )}

        {useGithub ? (
          <>
            <RepoPicker selected={selectedRepo} onSelect={pickRepo} />
            {(errors.owner || errors.repo || errors.branch) && (
              <p className="text-xs text-red-500">{errors.owner || errors.repo || errors.branch}</p>
            )}
            {selectedRepo && (
              <BranchSelect repo={selectedRepo} value={form.branch} onChange={(v) => set("branch", v)} />
            )}
          </>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              label="GitHub owner"
              placeholder="acme"
              mono
              value={form.owner}
              onChange={(e) => set("owner", e.target.value)}
              error={errors.owner}
            />
            <Input
              label="Repository"
              placeholder="web-app"
              mono
              value={form.repo}
              onChange={(e) => set("repo", e.target.value)}
              error={errors.repo}
            />
            <Input
              label="Branch"
              placeholder="main"
              mono
              value={form.branch}
              onChange={(e) => set("branch", e.target.value)}
              error={errors.branch}
            />
          </div>
        )}

        <Input
          label="Project name"
          placeholder="my-app"
          value={form.name}
          onChange={(e) => set("name", e.target.value)}
          error={errors.name}
        />
        <Textarea
          label="Description"
          placeholder="Optional"
          value={form.description}
          onChange={(e) => set("description", e.target.value)}
          error={errors.description}
          rows={2}
        />
      </form>
    </Modal>
  );
}
