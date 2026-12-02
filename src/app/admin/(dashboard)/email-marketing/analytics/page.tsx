import type { Metadata } from "next";
import Link from "next/link";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminEmailAnalyticsOverview, type TypeSummary } from "@/server/services/admin-email-analytics.service";
import { Pagination } from "@/components/shared/pagination";
import { DeliveryBlock, EngagementBlock, SectionCard, Stat } from "@/features/admin/email-analytics/metric-views";
import { METRIC_DEFINITIONS, formatRate } from "@/lib/analytics/email-metrics";

export const metadata: Metadata = { title: "Analytics · Email marketing · Admin" };
export const dynamic = "force-dynamic";

function TypeCard({ t, href }: { t: TypeSummary; href: string | null }) {
  return (
    <SectionCard title={t.label}>
      <DeliveryBlock d={t.delivery} />
      <EngagementBlock c={t.counts} e={t.engagement} />
      {href && <Link href={href} className="text-sm text-primary hover:underline">Open the detailed report →</Link>}
    </SectionCard>
  );
}

export default async function EmailAnalyticsPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const admin = await requireAdmin();
  const sp = await searchParams;
  const r = await adminEmailAnalyticsOverview(admin.id, { page: sp.page });
  if (!r.ok) return <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{r.message}</p>;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-heading text-2xl">E-mail analytics</h1>
        <p className="text-sm text-muted-foreground">
          Marketing campaigns, abandoned-cart reminders (P13) and incomplete-checkout reminders (P14) are reported separately. This page only reads: it never sends, retries or changes anything.
          {" "}{r.trackingNote} <Link href="/admin/email-marketing/analytics/recipients" className="text-primary hover:underline">Recipient delivery history →</Link> <Link href="/admin/email-marketing/analytics/diagnostics" className="text-primary hover:underline">Tracking diagnostics →</Link>
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <Stat label="Campaigns" value={r.totalCampaigns.toLocaleString("en-US")} />
        <Stat label="Unsubscribed contacts (all time)" value={r.unsubscribedContacts.toLocaleString("en-US")} />
        <Stat label="Confirmed delivery / bounces" value="Not available" hint={`${METRIC_DEFINITIONS.confirmedDelivery} ${METRIC_DEFINITIONS.verifiedBounces}`} />
      </div>
      <TypeCard t={r.marketing} href={null} />
      <TypeCard t={r.abandonedCart} href="/admin/email-marketing/analytics/recovery/ABANDONED_CART" />
      <TypeCard t={r.incompleteCheckout} href="/admin/email-marketing/analytics/recovery/INCOMPLETE_CHECKOUT" />
      <SectionCard title="Campaign reports">
        {r.campaigns.length === 0 ? <p className="text-sm text-muted-foreground">No campaigns yet.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-xs uppercase text-muted-foreground"><th className="py-2 pr-3">Campaign</th><th className="pr-3">Status</th><th className="pr-3">Recipients</th><th className="pr-3">Queued</th><th className="pr-3">SMTP accepted</th><th className="pr-3">Failed</th><th className="pr-3">Skipped</th><th className="pr-3">Unique opens</th><th className="pr-3">Unique clickers</th><th className="pr-3">Open rate</th><th>Click rate</th></tr></thead>
              <tbody>
                {r.campaigns.map((c) => (
                  <tr key={c.id} className="border-b last:border-0">
                    <td className="py-2 pr-3"><Link className="text-primary hover:underline" href={`/admin/email-marketing/analytics/campaigns/${c.id}`}>{c.name}</Link></td>
                    <td className="pr-3">{c.status}</td><td className="pr-3 tabular-nums">{c.delivery.recipients}</td><td className="pr-3 tabular-nums">{c.delivery.queued}</td>
                    <td className="pr-3 tabular-nums">{c.delivery.accepted}</td><td className="pr-3 tabular-nums">{c.delivery.failed}</td><td className="pr-3 tabular-nums">{c.delivery.skipped}</td>
                    <td className="pr-3 tabular-nums">{c.counts.opensUniqueUnflagged}</td><td className="pr-3 tabular-nums">{c.counts.clicksUniqueUnflagged}</td>
                    <td className="pr-3 tabular-nums">{formatRate(c.engagement.openRate)}</td><td className="tabular-nums">{formatRate(c.engagement.clickRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination page={r.page} pageCount={r.pageCount} basePath="/admin/email-marketing/analytics" searchParams={{}} />
      </SectionCard>
    </div>
  );
}
