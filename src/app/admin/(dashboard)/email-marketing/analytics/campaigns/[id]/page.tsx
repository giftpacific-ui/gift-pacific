import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminCampaignAnalytics } from "@/server/services/admin-email-analytics.service";
import { ReportView } from "@/features/admin/email-analytics/report-view";

export const metadata: Metadata = { title: "Campaign analytics · Email marketing · Admin" };
export const dynamic = "force-dynamic";

type SP = { page?: string };
export default async function CampaignAnalyticsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SP> }) {
  const admin = await requireAdmin();
  const { id } = await params;
  const sp = await searchParams;
  const r = await adminCampaignAnalytics(admin.id, id, { linksPage: sp.page });
  if (!r.ok) return <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{r.message}</p>;
  return <ReportView r={r} basePath={`/admin/email-marketing/analytics/campaigns/${id}`} />;
}
