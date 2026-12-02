import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminRecoveryAnalytics } from "@/server/services/admin-email-analytics.service";
import { ReportView } from "@/features/admin/email-analytics/report-view";

export const metadata: Metadata = { title: "Recovery e-mail analytics · Email marketing · Admin" };
export const dynamic = "force-dynamic";

type SP = { page?: string };
export default async function RecoveryAnalyticsPage({ params, searchParams }: { params: Promise<{ kind: string }>; searchParams: Promise<SP> }) {
  const admin = await requireAdmin();
  const { kind } = await params;
  const sp = await searchParams;
  const r = await adminRecoveryAnalytics(admin.id, kind, { linksPage: sp.page });
  if (!r.ok) return <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{r.message}</p>;
  return <ReportView r={r} basePath={`/admin/email-marketing/analytics/recovery/${kind}`} />;
}
