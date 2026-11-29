"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { deleteProject, updateProject } from "@/lib/resources";
import type { Project, ProjectTab } from "@/lib/types";
import { getErrorMessage, getFormErrors } from "@/lib/errors";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/Card";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Input } from "../ui/Input";
import { Textarea } from "../ui/Textarea";
import { useToast } from "../ui/Toast";
import { PushToDeployCard } from "./PushToDeployCard";

const PROJECT_FIELDS = ["name", "description", "githubOwner", "githubRepository", "githubBranch"] as const;

export function SettingsTab({
  project,
  onUpdated,
  onWebhookChanged,
  onNavigate,
}: {
  project: Project;
  onUpdated: () => void;
  onWebhookChanged?: () => void;
  onNavigate?: (tab: ProjectTab) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [form, setForm] = useState({
    name: project.name,
    description: project.description ?? "",
    githubOwner: project.githubOwner,
    githubRepository: project.githubRepository,
    githubBranch: project.githubBranch || "main",
  });
  const [errors, setErrors] = useState<Partial<Record<keyof typeof form, string>>>({});
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setErrors((er) => ({ ...er, [k]: undefined }));
  };

  const dirty =
    form.name !== project.name ||
    form.description !== (project.description ?? "") ||
    form.githubOwner !== project.githubOwner ||
    form.githubRepository !== project.githubRepository ||
    form.githubBranch !== (project.githubBranch || "main");

  async function save(e: FormEvent) {
    e.preventDefault();
    const errs: typeof errors = {};
    if (!form.name.trim()) errs.name = "Name is required";
    if (!form.githubOwner.trim()) errs.githubOwner = "Owner is required";
    if (!form.githubRepository.trim()) errs.githubRepository = "Repository is required";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      await updateProject(project.id, {
        name: form.name.trim(),
        description: form.description.trim(),
        githubOwner: form.githubOwner.trim(),
        githubRepository: form.githubRepository.trim(),
        githubBranch: form.githubBranch.trim() || "main",
      });
      toast.success("Project updated");
      onUpdated();
    } catch (err) {
      const { fieldErrors, message } = getFormErrors(err, PROJECT_FIELDS);
      setErrors(fieldErrors);
      if (message) toast.error("Couldn't update project", message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setDeleting(true);
    try {
      await deleteProject(project.id);
      toast.success("Project deleted", project.name);
      router.replace("/dashboard");
    } catch (err) {
      toast.error("Couldn't delete project", getErrorMessage(err));
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>General</CardTitle>
            <CardDescription>Update your project name, description and source repository.</CardDescription>
          </div>
        </CardHeader>
        <form onSubmit={save} noValidate>
          <CardContent className="space-y-4">
            <Input label="Project name" value={form.name} onChange={set("name")} error={errors.name} />
            <Textarea
              label="Description"
              value={form.description}
              onChange={set("description")}
              error={errors.description}
              rows={2}
            />
            <div className="grid gap-4 sm:grid-cols-3">
              <Input
                label="GitHub owner"
                mono
                value={form.githubOwner}
                onChange={set("githubOwner")}
                error={errors.githubOwner}
              />
              <Input
                label="Repository"
                mono
                value={form.githubRepository}
                onChange={set("githubRepository")}
                error={errors.githubRepository}
              />
              <Input
                label="Branch"
                mono
                value={form.githubBranch}
                onChange={set("githubBranch")}
                error={errors.githubBranch}
              />
            </div>
          </CardContent>
          <div className="flex justify-end border-t border-zinc-200 px-5 py-3 dark:border-zinc-800">
            <Button type="submit" loading={saving} disabled={!dirty}>
              Save changes
            </Button>
          </div>
        </form>
      </Card>

      <PushToDeployCard project={project} onChanged={onWebhookChanged} onNavigate={onNavigate} />

      <Card className="border-red-200 dark:border-red-500/30">
        <CardHeader className="border-red-200 dark:border-red-500/20">
          <div>
            <CardTitle className="text-red-600 dark:text-red-400">Danger zone</CardTitle>
            <CardDescription>Irreversible actions for this project.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-medium">Delete this project</p>
            <p className="text-sm text-zinc-500">
              Permanently removes all services, environments, variables and deployments.
            </p>
          </div>
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete project
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={remove}
        loading={deleting}
        title="Delete project"
        description="This action cannot be undone. All associated data will be permanently deleted."
        confirmLabel="Delete project"
        confirmText={project.name}
      />
    </div>
  );
}
