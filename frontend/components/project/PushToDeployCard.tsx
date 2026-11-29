"use client";

import { useState } from "react";
import { AlertTriangle, ExternalLink, Info, Webhook, Zap } from "lucide-react";
import { useFetch } from "@/lib/hooks";
import { disableWebhook, enableWebhook, getWebhookStatus } from "@/lib/resources";
import type { Project, ProjectTab, WebhookEnableResult } from "@/lib/types";
import { getErrorMessage } from "@/lib/errors";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/Card";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { CopyField } from "../ui/CopyButton";
import { Modal } from "../ui/Modal";
import { Skeleton } from "../ui/Skeleton";
import { useToast } from "../ui/Toast";

function ManualSetupDialog({
  result,
  project,
  onClose,
}: {
  result: WebhookEnableResult | null;
  project: Project;
  onClose: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const hooksUrl = `https://github.com/${project.githubOwner}/${project.githubRepository}/settings/hooks/new`;
  return (
    <Modal
      open={Boolean(result)}
      onClose={() => {
        if (acknowledged) onClose();
      }}
      title="Add the webhook on GitHub"
      description="DevForge couldn't create the webhook automatically. Add it manually with the values below."
      footer={
        <Button onClick={onClose} disabled={!acknowledged}>
          Done
        </Button>
      }
    >
      {result && (
        <div className="space-y-4 text-sm">
          <div className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              This secret is shown <strong>only once</strong>. Copy it now — you won&apos;t be able to see it again.
              Disabling and re-enabling push to deploy generates a new one.
            </p>
          </div>
          <ol className="list-decimal space-y-3 pl-5 text-zinc-600 dark:text-zinc-400">
            <li>
              Open{" "}
              <a
                href={hooksUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                repository webhook settings <ExternalLink className="h-3 w-3" />
              </a>
            </li>
            <li className="space-y-1.5">
              <p>
                <span className="font-medium text-zinc-900 dark:text-zinc-100">Payload URL</span>
              </p>
              {result.payloadUrl ? (
                <CopyField value={result.payloadUrl} label="payload URL" />
              ) : (
                <p className="text-xs">Not provided by the server.</p>
              )}
            </li>
            <li>
              <span className="font-medium text-zinc-900 dark:text-zinc-100">Content type</span>:{" "}
              <code className="font-mono text-xs">application/json</code>
            </li>
            <li className="space-y-1.5">
              <p>
                <span className="font-medium text-zinc-900 dark:text-zinc-100">Secret</span>
              </p>
              {result.secret ? (
                <CopyField value={result.secret} label="secret" />
              ) : (
                <p className="text-xs">Not provided by the server.</p>
              )}
            </li>
            <li>
              Choose <span className="font-medium text-zinc-900 dark:text-zinc-100">Just the push event</span> and save.
            </li>
          </ol>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 accent-indigo-600"
            />
            I&apos;ve copied the secret
          </label>
        </div>
      )}
    </Modal>
  );
}

export function PushToDeployCard({
  project,
  onChanged,
  onNavigate,
}: {
  project: Project;
  onChanged?: () => void;
  onNavigate?: (tab: ProjectTab) => void;
}) {
  const toast = useToast();
  const status = useFetch(`webhook:${project.id}`, () => getWebhookStatus(project.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [manual, setManual] = useState<WebhookEnableResult | null>(null);
  const [manualNonce, setManualNonce] = useState(0);

  const s = status.data;
  const enabled = Boolean(s?.autoDeploy || s?.hasWebhook);
  const branch = project.githubBranch || "main";

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      const res = await enableWebhook(project.id);
      if (res.manual) {
        setManualNonce((n) => n + 1);
        setManual(res);
      } else {
        toast.success("Push to deploy enabled", `Webhook added to ${project.githubOwner}/${project.githubRepository}`);
      }
      status.reload();
      onChanged?.();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setError(null);
    try {
      await disableWebhook(project.id);
      toast.success("Push to deploy disabled");
      setConfirmDisable(false);
      status.reload();
      onChanged?.();
    } catch (err) {
      toast.error("Couldn't disable push to deploy", getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900">
            <Webhook className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              Push to deploy
              {status.loading ? null : enabled ? (
                <Badge tone="green">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Enabled
                </Badge>
              ) : (
                <Badge tone="zinc">Disabled</Badge>
              )}
            </CardTitle>
            <CardDescription>
              Automatically deploy when commits are pushed to{" "}
              <span className="font-mono">
                {project.githubOwner}/{project.githubRepository}@{branch}
              </span>
              .
            </CardDescription>
          </div>
        </div>
        {!status.loading &&
          (enabled ? (
            <Button variant="outline" onClick={() => setConfirmDisable(true)} disabled={busy}>
              Disable
            </Button>
          ) : (
            <Button onClick={enable} loading={busy}>
              <Zap className="h-4 w-4" /> Enable
            </Button>
          ))}
      </CardHeader>
      <CardContent className="space-y-4">
        {status.loading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : status.error && !s ? (
          <p className="text-sm text-zinc-500">
            {status.error}{" "}
            <button type="button" onClick={status.reload} className="text-indigo-500 hover:underline">
              Retry
            </button>
          </p>
        ) : (
          <>
            {error && (
              <div
                role="alert"
                className="flex gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <p>{error}</p>
              </div>
            )}
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-zinc-500">GitHub webhook</dt>
                <dd className="mt-0.5 font-medium">
                  {s?.hasWebhook ? (
                    <>
                      Installed
                      {s.githubWebhookId && (
                        <span className="ml-1.5 font-mono text-xs text-zinc-500">#{s.githubWebhookId}</span>
                      )}
                    </>
                  ) : enabled ? (
                    "Manual setup"
                  ) : (
                    "Not installed"
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500">Branch</dt>
                <dd className="mt-0.5 font-mono font-medium">{branch}</dd>
              </div>
            </dl>
            {s?.payloadUrl && (
              <div className="space-y-1.5">
                <p className="text-xs text-zinc-500">Payload URL</p>
                <CopyField value={s.payloadUrl} label="payload URL" />
              </div>
            )}
            {enabled && (
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Only environments with auto-deploy turned on are deployed on push.{" "}
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate("environments")}
                    className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    Manage environments
                  </button>
                )}
              </p>
            )}
            <div className="flex gap-2 rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/30 dark:text-zinc-400">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <p>
                GitHub must be able to reach the API at <code className="font-mono">PUBLIC_API_URL</code>. For local
                development, expose the backend through a public tunnel (e.g. ngrok or cloudflared) and set{" "}
                <code className="font-mono">PUBLIC_API_URL</code> to the tunnel URL.
              </p>
            </div>
          </>
        )}
      </CardContent>

      <ManualSetupDialog key={manualNonce} result={manual} project={project} onClose={() => setManual(null)} />

      <ConfirmDialog
        open={confirmDisable}
        onClose={() => setConfirmDisable(false)}
        onConfirm={disable}
        loading={busy}
        title="Disable push to deploy?"
        description="The GitHub webhook will be removed and pushes will no longer trigger deployments."
        confirmLabel="Disable"
      />
    </Card>
  );
}
