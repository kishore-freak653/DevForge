"use client";

import { PageHeader } from "@/components/AppShell";
import { AuditTimeline } from "@/components/AuditTimeline";
import { Card } from "@/components/ui/Card";

export default function ActivityPage() {
  return (
    <>
      <PageHeader title="Activity" description="An audit trail of every change across your account." />
      <Card className="p-5 sm:p-6">
        <AuditTimeline />
      </Card>
    </>
  );
}
