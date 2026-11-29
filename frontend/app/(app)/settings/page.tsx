"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Moon, Sun } from "lucide-react";
import { Github } from "@/components/GithubIcon";
import { useAuth } from "@/components/AuthProvider";
import { PageHeader } from "@/components/AppShell";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/Card";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { API_URL } from "@/lib/api";
import { useFetch, useTheme } from "@/lib/hooks";
import { disconnectGithub, getGithubStatus, listSessions, logoutAll, revokeSession } from "@/lib/resources";
import type { Session } from "@/lib/types";
import { getErrorMessage } from "@/lib/errors";
import { formatDate, timeAgo } from "@/lib/utils";

/** Rough "Browser on OS" label from a user-agent string. */
function describeDevice(userAgent: string | null): string {
  if (!userAgent) return "Unknown device";
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : /curl\//i.test(ua)
              ? "curl"
              : null;
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /iPhone|iPad|iOS/.test(ua)
        ? "iOS"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? ua.slice(0, 60);
}

function SessionsCard() {
  const toast = useToast();
  const { logout } = useAuth();
  const { data: sessions, loading, reload } = useFetch<Session[]>("auth-sessions", listSessions);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busyAll, setBusyAll] = useState(false);

  async function revoke(session: Session) {
    setRevoking(session.id);
    try {
      const wasCurrent = await revokeSession(session.id);
      if (wasCurrent) {
        await logout();
        return;
      }
      toast.success("Session revoked");
      reload();
    } catch (err) {
      toast.error("Couldn't revoke session", getErrorMessage(err));
    } finally {
      setRevoking(null);
    }
  }

  async function revokeAll() {
    setBusyAll(true);
    try {
      await logoutAll();
      setConfirmAll(false);
      await logout();
    } catch (err) {
      toast.error("Couldn't log out everywhere", getErrorMessage(err));
    } finally {
      setBusyAll(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Sessions</CardTitle>
          <CardDescription>Devices currently signed in to your account.</CardDescription>
        </div>
        <Button variant="outline" onClick={() => setConfirmAll(true)} disabled={!sessions?.length}>
          Log out everywhere
        </Button>
      </CardHeader>
      <CardContent>
        {loading && !sessions ? (
          <Skeleton className="h-10 w-full" />
        ) : !sessions?.length ? (
          <p className="text-sm text-zinc-500">No active sessions.</p>
        ) : (
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {sessions.map((s) => (
              <li key={s.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium" title={s.userAgent ?? undefined}>
                      {describeDevice(s.userAgent)}
                    </p>
                    {s.current && <Badge tone="green">This device</Badge>}
                  </div>
                  <p className="truncate text-sm text-zinc-500">
                    {s.ip ?? "Unknown IP"} · Signed in {formatDate(s.createdAt)} · Active {timeAgo(s.lastUsedAt)}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  loading={revoking === s.id}
                  disabled={revoking !== null}
                  onClick={() => revoke(s)}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <ConfirmDialog
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        onConfirm={revokeAll}
        loading={busyAll}
        destructive
        title="Log out everywhere?"
        description="This signs out every device, including this one. You'll need to log in again."
        confirmLabel="Log out everywhere"
      />
    </Card>
  );
}

/** Shows a toast for ?github=connected|error after the OAuth redirect, then strips the param. */
function GithubCallbackToast({ onConnected }: { onConnected: () => void }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const handled = useRef(false);
  const status = params.get("github");

  useEffect(() => {
    if (!status || handled.current) return;
    handled.current = true;
    if (status === "connected") {
      toast.success("GitHub connected", "You can now import repositories.");
      onConnected();
    } else if (status === "error") {
      const reason = params.get("reason") || params.get("message");
      toast.error("GitHub connection failed", reason ?? "Please try again.");
    }
    router.replace(pathname);
  }, [status, params, toast, router, pathname, onConnected]);

  return null;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
      <dt className="text-sm text-zinc-500 dark:text-zinc-400">{label}</dt>
      <dd className="min-w-0 truncate text-sm font-medium">{children}</dd>
    </div>
  );
}

export default function SettingsPage() {
  const { user, refresh } = useAuth();
  const toast = useToast();
  const { theme, toggle } = useTheme();
  const { data: gh, loading, reload } = useFetch("github-status", getGithubStatus);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  async function disconnect() {
    setBusy(true);
    try {
      await disconnectGithub();
      toast.success("GitHub disconnected");
      setConfirm(false);
      reload();
      refresh();
    } catch (err) {
      toast.error("Couldn't disconnect", getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Suspense>
        <GithubCallbackToast
          onConnected={() => {
            reload();
            refresh();
          }}
        />
      </Suspense>
      <PageHeader title="Settings" description="Manage your account and integrations." />

      <div className="space-y-6">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Account</CardTitle>
              <CardDescription>Your personal account information.</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <dl className="divide-y divide-zinc-200 dark:divide-zinc-800">
              <Row label="Name">{user?.name}</Row>
              <Row label="Email">{user?.email}</Row>
              <Row label="Member since">{formatDate(user?.createdAt)}</Row>
              <Row label="User ID">
                <span className="font-mono text-xs">{user?.id}</span>
              </Row>
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>GitHub</CardTitle>
              <CardDescription>Connect GitHub to import repositories and pick branches.</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            {loading ? (
              <Skeleton className="h-10 w-full" />
            ) : (
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 dark:border-zinc-800">
                    <Github className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium">GitHub</p>
                      {gh?.connected ? <Badge tone="green">Connected</Badge> : <Badge>Not connected</Badge>}
                    </div>
                    <p className="truncate text-sm text-zinc-500">
                      {gh?.connected ? `@${gh.githubUsername ?? user?.githubUsername ?? "unknown"}` : "No account linked"}
                    </p>
                  </div>
                </div>
                {gh?.connected ? (
                  <Button variant="outline" onClick={() => setConfirm(true)}>
                    Disconnect
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      // External backend URL (OAuth redirect), not an internal route.
                      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                      window.location.assign(`${API_URL}/api/github/connect`);
                    }}
                  >
                    <Github className="h-4 w-4" /> Connect GitHub
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <SessionsCard />

        <Card>
          <CardHeader>
            <div>
              <CardTitle>Appearance</CardTitle>
              <CardDescription>Choose how DevForge looks to you.</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="flex items-center justify-between gap-4">
            <p className="text-sm">Theme: {theme === "dark" ? "Dark" : "Light"}</p>
            <Button variant="outline" onClick={toggle}>
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              Switch to {theme === "dark" ? "light" : "dark"}
            </Button>
          </CardContent>
        </Card>
      </div>

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={disconnect}
        loading={busy}
        title="Disconnect GitHub?"
        description="Existing projects keep working, but you won't be able to browse repositories until you reconnect."
        confirmLabel="Disconnect"
      />
    </>
  );
}
