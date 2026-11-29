"use client";

import { useState, type FormEvent } from "react";
import { Box, Check, KeyRound, Pencil, Plus, Trash2, X, Zap } from "lucide-react";
import { useFetch } from "@/lib/hooks";
import {
  createEnvironment,
  createVariable,
  deleteEnvironment,
  deleteVariable,
  listVariables,
  updateEnvironment,
  updateVariable,
} from "@/lib/resources";
import type { EnvVariable, Environment } from "@/lib/types";
import { getErrorMessage, getFormErrors, isConflict } from "@/lib/errors";
import { cn, ENV_KEY_REGEX, timeAgo } from "@/lib/utils";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Skeleton } from "../ui/Skeleton";
import { Switch } from "../ui/Switch";
import { Tooltip } from "../ui/Tooltip";
import { useToast } from "../ui/Toast";

const ENV_NAME_RE = /^[A-Za-z0-9_-]+$/;
const keyError = (k: string) =>
  !k ? "Key is required" : !ENV_KEY_REGEX.test(k) ? "Letters, digits and _ only; can't start with a digit" : undefined;

function VariableRow({
  variable,
  projectId,
  envId,
  onChanged,
  onDelete,
}: {
  variable: EnvVariable;
  projectId: string;
  envId: string;
  onChanged: () => void;
  onDelete: () => void;
}) {
  const toast = useToast();
  const [mode, setMode] = useState<"view" | "value" | "key">("view");
  const [value, setValue] = useState("");
  const [key, setKey] = useState(variable.key);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  function cancel() {
    setMode("view");
    setValue("");
    setKey(variable.key);
    setError(undefined);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (mode === "key") {
      const err = keyError(key.trim());
      if (err) return setError(err);
    }
    setSaving(true);
    try {
      await updateVariable(projectId, envId, variable.id, mode === "key" ? { key: key.trim() } : { value });
      toast.success(mode === "key" ? "Variable renamed" : "Value updated", mode === "key" ? key.trim() : variable.key);
      cancel();
      onChanged();
    } catch (err) {
      const { fieldErrors, message } = getFormErrors(err, ["key", "value"] as const);
      setError(fieldErrors.key ?? fieldErrors.value ?? message ?? undefined);
    } finally {
      setSaving(false);
    }
  }

  return (
    <tr className="border-b border-zinc-200 last:border-0 dark:border-zinc-800">
      <td className="px-4 py-2.5 align-top">
        {mode === "key" ? (
          <form onSubmit={save} id={`k-${variable.id}`}>
            <Input
              autoFocus
              mono
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setError(undefined);
              }}
              error={error}
              aria-label="Variable key"
              className="h-8"
            />
          </form>
        ) : (
          <span className="break-all font-mono text-sm">{variable.key}</span>
        )}
      </td>
      <td className="px-4 py-2.5 align-top">
        {mode === "value" ? (
          <form onSubmit={save} id={`v-${variable.id}`}>
            <Input
              autoFocus
              mono
              type="password"
              autoComplete="off"
              placeholder="New value"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setError(undefined);
              }}
              error={error}
              aria-label={`New value for ${variable.key}`}
              className="h-8"
            />
          </form>
        ) : (
          <div className="flex items-center gap-2">
            <span className="select-none font-mono text-sm tracking-widest text-zinc-400">••••••••</span>
            <button
              type="button"
              onClick={() => setMode("value")}
              className="whitespace-nowrap text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              Set new value
            </button>
          </div>
        )}
      </td>
      <td className="hidden px-4 py-2.5 align-top text-xs text-zinc-500 sm:table-cell">
        <span className="leading-8">{timeAgo(variable.updatedAt ?? variable.createdAt)}</span>
      </td>
      <td className="px-2 py-2.5 text-right align-top">
        {mode === "view" ? (
          <div className="flex justify-end">
            <Button variant="ghost" size="icon" onClick={() => setMode("key")} aria-label={`Rename ${variable.key}`}>
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button variant="ghost" size="icon" onClick={onDelete} aria-label={`Delete ${variable.key}`}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : (
          <div className="flex justify-end">
            <Button
              variant="ghost"
              size="icon"
              type="submit"
              form={mode === "key" ? `k-${variable.id}` : `v-${variable.id}`}
              loading={saving}
              aria-label="Save"
            >
              {!saving && <Check className="h-4 w-4 text-emerald-500" />}
            </Button>
            <Button variant="ghost" size="icon" onClick={cancel} aria-label="Cancel">
              <X className="h-4 w-4" />
            </Button>
          </div>
        )}
      </td>
    </tr>
  );
}

function VariablesTable({ projectId, env }: { projectId: string; env: Environment }) {
  const toast = useToast();
  const vars = useFetch(`vars:${env.id}`, () => listVariables(projectId, env.id));
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [keyErr, setKeyErr] = useState<string>();
  const [valueErr, setValueErr] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [toDelete, setToDelete] = useState<EnvVariable | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    const k = newKey.trim();
    const err = keyError(k) ?? (vars.data?.some((v) => v.key === k) ? "Key already exists" : undefined);
    if (err) return setKeyErr(err);
    setValueErr(undefined);
    setAdding(true);
    try {
      await createVariable(projectId, env.id, k, newValue);
      toast.success("Variable added", k);
      setNewKey("");
      setNewValue("");
      vars.reload();
    } catch (error) {
      const { fieldErrors, message } = getFormErrors(error, ["key", "value"] as const);
      setKeyErr(fieldErrors.key ?? (isConflict(error) ? (message ?? undefined) : undefined));
      setValueErr(fieldErrors.value);
      if (message && !isConflict(error)) toast.error("Couldn't add variable", message);
    } finally {
      setAdding(false);
    }
  }

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deleteVariable(projectId, env.id, toDelete.id);
      toast.success("Variable deleted", toDelete.key);
      setToDelete(null);
      vars.reload();
    } catch (err) {
      toast.error("Couldn't delete variable", getErrorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  const list = vars.data ?? [];

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div>
          <h3 className="text-sm font-semibold">
            Environment variables <span className="font-mono text-zinc-500">· {env.name}</span>
          </h3>
          <p className="mt-0.5 text-xs text-zinc-500">Values are encrypted and write-only — they are never shown again.</p>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[480px] text-left">
          <thead className="bg-zinc-50 text-xs font-medium uppercase tracking-wide text-zinc-500 dark:bg-zinc-900/60">
            <tr>
              <th className="px-4 py-2 font-medium">Key</th>
              <th className="px-4 py-2 font-medium">Value</th>
              <th className="hidden px-4 py-2 font-medium sm:table-cell">Updated</th>
              <th className="w-24 px-4 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {vars.loading ? (
              Array.from({ length: 3 }).map((_, i) => (
                <tr key={i} className="border-b border-zinc-200 dark:border-zinc-800">
                  <td className="px-4 py-3" colSpan={4}>
                    <Skeleton className="h-5 w-full" />
                  </td>
                </tr>
              ))
            ) : vars.error && !vars.data ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-sm text-zinc-500">
                  {vars.error}{" "}
                  <button type="button" onClick={vars.reload} className="text-indigo-500 hover:underline">
                    Retry
                  </button>
                </td>
              </tr>
            ) : list.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-sm text-zinc-500">
                  No variables in this environment yet.
                </td>
              </tr>
            ) : (
              list.map((v) => (
                <VariableRow
                  key={v.id}
                  variable={v}
                  projectId={projectId}
                  envId={env.id}
                  onChanged={vars.reload}
                  onDelete={() => setToDelete(v)}
                />
              ))
            )}
          </tbody>
        </table>
      </div>
      <form
        onSubmit={add}
        noValidate
        className="grid gap-3 border-t border-zinc-200 bg-zinc-50/60 p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-start dark:border-zinc-800 dark:bg-zinc-900/30"
      >
        <Input
          mono
          placeholder="KEY_NAME"
          aria-label="New variable key"
          value={newKey}
          onChange={(e) => {
            setNewKey(e.target.value);
            setKeyErr(undefined);
          }}
          error={keyErr}
          autoComplete="off"
        />
        <Input
          mono
          type="password"
          placeholder="value"
          aria-label="New variable value"
          value={newValue}
          onChange={(e) => {
            setNewValue(e.target.value);
            setValueErr(undefined);
          }}
          error={valueErr}
          autoComplete="new-password"
        />
        <Button type="submit" variant="secondary" loading={adding}>
          <Plus className="h-4 w-4" /> Add
        </Button>
      </form>

      <ConfirmDialog
        open={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        onConfirm={confirmDelete}
        loading={deleting}
        title={`Delete ${toDelete?.key ?? "variable"}?`}
        description="Services in this environment will no longer receive this variable on their next deployment."
        confirmLabel="Delete variable"
      />
    </Card>
  );
}

function AutoDeployToggle({
  projectId,
  env,
  branch,
  onChanged,
}: {
  projectId: string;
  env: Environment;
  branch: string;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [override, setOverride] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const checked = override ?? Boolean(env.autoDeploy);

  async function toggle(v: boolean) {
    setOverride(v);
    setBusy(true);
    try {
      await updateEnvironment(projectId, env.id, { autoDeploy: v });
      toast.success(v ? "Auto-deploy enabled" : "Auto-deploy disabled", `${env.name} · ${branch}`);
      onChanged();
    } catch (err) {
      setOverride(null);
      toast.error("Couldn't update auto-deploy", getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Tooltip content={`Deploy on push to ${branch}`}>
      <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-zinc-200 px-3 text-xs font-medium dark:border-zinc-800">
        <Zap className={cn("h-3.5 w-3.5", checked ? "text-amber-500" : "text-zinc-400")} />
        Auto-deploy
        <Switch
          size="sm"
          checked={checked}
          disabled={busy}
          onChange={toggle}
          label={`Auto-deploy ${env.name} on push to ${branch}`}
        />
      </label>
    </Tooltip>
  );
}

export function EnvironmentsTab({
  projectId,
  branch = "main",
  environments,
  loading,
  error,
  reload,
}: {
  projectId: string;
  branch?: string;
  environments: Environment[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}) {
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modal, setModal] = useState<{ mode: "create" | "rename"; env?: Environment } | null>(null);
  const [name, setName] = useState("");
  const [nameErr, setNameErr] = useState<string>();
  const [newAutoDeploy, setNewAutoDeploy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toDelete, setToDelete] = useState<Environment | null>(null);
  const [deleting, setDeleting] = useState(false);

  const selected = environments.find((e) => e.id === selectedId) ?? environments[0] ?? null;

  function openModal(mode: "create" | "rename", env?: Environment) {
    setModal({ mode, env });
    setName(env?.name ?? "");
    setNameErr(undefined);
    setNewAutoDeploy(false);
  }

  async function saveEnv(e: FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (!n) return setNameErr("Name is required");
    if (!ENV_NAME_RE.test(n)) return setNameErr("Use letters, digits, - and _ only");
    setSaving(true);
    try {
      if (modal?.mode === "rename" && modal.env) {
        await updateEnvironment(projectId, modal.env.id, n);
        toast.success("Environment renamed", n);
      } else {
        const created = await createEnvironment(projectId, n, { autoDeploy: newAutoDeploy });
        toast.success("Environment created", n);
        if (created?.id) setSelectedId(created.id);
      }
      setModal(null);
      reload();
    } catch (err) {
      const { fieldErrors, message } = getFormErrors(err, ["name"] as const);
      const conflict = isConflict(err);
      setNameErr(fieldErrors.name ?? (conflict ? (message ?? undefined) : undefined));
      if (message && !conflict) toast.error(modal?.mode === "rename" ? "Couldn't rename environment" : "Couldn't create environment", message);
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deleteEnvironment(projectId, toDelete.id);
      toast.success("Environment deleted", toDelete.name);
      if (selectedId === toDelete.id) setSelectedId(null);
      setToDelete(null);
      reload();
    } catch (err) {
      toast.error("Couldn't delete environment", getErrorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="flex gap-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-8 w-28 rounded-full" />
          ))}
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && !environments.length ? (
        <EmptyState
          icon={Box}
          title="Couldn't load environments"
          description={error}
          action={
            <Button variant="outline" onClick={reload}>
              Retry
            </Button>
          }
        />
      ) : environments.length === 0 ? (
        <EmptyState
          icon={Box}
          title="No environments yet"
          description="Create environments like production, staging or preview, each with its own variables."
          action={
            <Button onClick={() => openModal("create")}>
              <Plus className="h-4 w-4" /> New environment
            </Button>
          }
        />
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Environments">
              {environments.map((env) => {
                const active = env.id === selected?.id;
                return (
                  <button
                    key={env.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSelectedId(env.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500",
                      active
                        ? "border-indigo-500/50 bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300"
                        : "border-zinc-200 text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:border-zinc-700 dark:hover:text-zinc-100",
                    )}
                  >
                    <span
                      className={cn("h-1.5 w-1.5 rounded-full", active ? "bg-indigo-500" : "bg-zinc-400 dark:bg-zinc-600")}
                    />
                    {env.name}
                    {env.autoDeploy && (
                      <Zap className="h-3 w-3 text-amber-500" aria-label={`Auto-deploys on push to ${branch}`} />
                    )}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => openModal("create")}
                className="inline-flex items-center gap-1 rounded-full border border-dashed border-zinc-300 px-3 py-1.5 text-sm text-zinc-500 hover:border-zinc-400 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-700 dark:hover:text-zinc-100"
              >
                <Plus className="h-3.5 w-3.5" /> New
              </button>
            </div>
            {selected && (
              <div className="flex flex-wrap gap-2">
                <AutoDeployToggle
                  key={`${selected.id}:${String(selected.autoDeploy)}`}
                  projectId={projectId}
                  env={selected}
                  branch={branch}
                  onChanged={reload}
                />
                <Button variant="outline" size="sm" onClick={() => openModal("rename", selected)}>
                  <Pencil className="h-3.5 w-3.5" /> Rename
                </Button>
                <Button variant="outline" size="sm" onClick={() => setToDelete(selected)}>
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </Button>
              </div>
            )}
          </div>
          {selected ? (
            <VariablesTable key={selected.id} projectId={projectId} env={selected} />
          ) : (
            <EmptyState icon={KeyRound} title="Select an environment" />
          )}
        </>
      )}

      <Modal
        open={Boolean(modal)}
        onClose={() => setModal(null)}
        size="sm"
        title={modal?.mode === "rename" ? "Rename environment" : "New environment"}
        footer={
          <>
            <Button variant="outline" onClick={() => setModal(null)} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" form="env-form" loading={saving}>
              {modal?.mode === "rename" ? "Save" : "Create"}
            </Button>
          </>
        }
      >
        <form id="env-form" onSubmit={saveEnv} noValidate>
          <Input
            autoFocus
            label="Name"
            placeholder="production"
            mono
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameErr(undefined);
            }}
            error={nameErr}
          />
          {modal?.mode === "create" && (
            <div className="mt-4 flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
              <div>
                <p className="text-sm font-medium">Auto-deploy</p>
                <p className="text-xs text-zinc-500">
                  Deploy on push to <span className="font-mono">{branch}</span> (requires push to deploy).
                </p>
              </div>
              <Switch checked={newAutoDeploy} onChange={setNewAutoDeploy} label="Auto-deploy on push" />
            </div>
          )}
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        onConfirm={confirmDelete}
        loading={deleting}
        title={`Delete ${toDelete?.name ?? "environment"}?`}
        description="All variables in this environment will be permanently deleted."
        confirmLabel="Delete environment"
        confirmText={toDelete?.name}
      />
    </div>
  );
}
