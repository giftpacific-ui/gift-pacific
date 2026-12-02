import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { METRIC_DEFINITIONS, formatRate, type EngagementMetrics, type TrackingCounts } from "@/lib/analytics/email-metrics";
import type { DeliveryInput } from "@/lib/analytics/email-metrics";
import { Pagination } from "@/components/shared/pagination";
import type { AttributedOrders, Ga4Snapshot, LinkPage } from "@/server/services/admin-email-analytics.service";

const n = (v: number) => v.toLocaleString("en-US");

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md border p-3" title={hint}>
      <div className="text-xs uppercase text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

/** Delivery figures. Bounces and confirmed delivery are shown as NOT AVAILABLE (never 0): Gmail SMTP reports neither. */
export function DeliveryBlock({ d }: { d: DeliveryInput }) {
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Recipients" value={n(d.recipients)} />
        <Stat label="Queued / pending" value={n(d.queued)} />
        <Stat label="SMTP accepted" value={n(d.accepted)} hint="Accepted by the SMTP server. Not confirmed delivery." />
        <Stat label="Failed" value={n(d.failed)} hint="SMTP attempts that failed. Not bounces." />
        <Stat label="Skipped" value={n(d.skipped)} hint="Deliberately not sent (consent, suppression…)." />
        <Stat label="Verified bounces" value="Not available" hint="No bounce source with the current SMTP provider." />
      </div>
      <p className="text-xs text-muted-foreground">
        Confirmed delivery and inbox/spam placement: not available. {METRIC_DEFINITIONS.smtpAccepted}
      </p>
    </div>
  );
}

export function EngagementBlock({ c, e }: { c: TrackingCounts; e: EngagementMetrics }) {
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-4">
        <Stat label="Opens (raw)" value={n(c.opensRaw)} hint={`${n(c.opensFlagged)} flagged proxy/automated`} />
        <Stat label="Unique opens" value={n(c.opensUniqueUnflagged)} hint={METRIC_DEFINITIONS.uniqueOpens} />
        <Stat label="Clicks (raw)" value={n(c.clicksRaw)} hint={`${n(c.clicksFlagged)} flagged automated`} />
        <Stat label="Unique clickers" value={n(c.clicksUniqueUnflagged)} hint={METRIC_DEFINITIONS.uniqueClicks} />
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        <Stat label="Open rate" value={formatRate(e.openRate)} hint={METRIC_DEFINITIONS.openRate} />
        <Stat label="Click rate" value={formatRate(e.clickRate)} hint={METRIC_DEFINITIONS.clickRate} />
        <Stat label="Click-to-open" value={formatRate(e.clickToOpenRate)} hint={METRIC_DEFINITIONS.clickToOpenRate} />
        <Stat label="SMTP acceptance" value={formatRate(e.smtpAcceptanceRate)} hint="SMTP accepted ÷ (accepted + failed). Not a delivery rate." />
      </div>
      <p className="text-xs text-muted-foreground">
        Open figures are incomplete and inaccurate by nature: blocked images hide real opens, and mail-provider proxies, Apple Mail Privacy Protection and security scanners
        create opens nobody made. Treat opens as a trend, never as a headcount of readers.
      </p>
      {c.cappedSubjects > 0 && (
        <p role="note" className="text-xs text-amber-700 dark:text-amber-400">
          {c.cappedSubjects.toLocaleString("en-US")} recipient{c.cappedSubjects === 1 ? "" : "s"} reached the storage limit of 200 raw events per type, so their raw opens/clicks are cut off (usually a bot or a scanner). Unique counts are not affected.
        </p>
      )}
    </div>
  );
}

export function LinksTable({ links, basePath }: { links: LinkPage; basePath: string }) {
  if (links.total === 0) return <p className="text-sm text-muted-foreground">No tracked links yet (tracking applies to e-mails sent after it was configured).</p>;
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-left text-xs uppercase text-muted-foreground"><th className="py-2 pr-4">Link</th><th className="pr-4">Raw clicks</th><th className="pr-4">Unique clickers</th><th>Flagged</th></tr></thead>
          <tbody>
            {links.rows.map((l) => (
              <tr key={l.linkId ?? l.destination} className="border-b last:border-0">
                <td className="max-w-[28rem] truncate py-2 pr-4" title={l.destination}>{l.destination}</td>
                <td className="pr-4 tabular-nums">{n(l.clicksRaw)}</td><td className="pr-4 tabular-nums">{n(l.clicksUnique)}</td><td className="tabular-nums">{n(l.clicksFlagged)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">{n(links.total)} tracked link{links.total === 1 ? "" : "s"}, listed in the order they were first sent · page {links.page} of {links.pageCount}.</p>
      {links.pageCount > 1 && <Pagination page={links.page} pageCount={links.pageCount} basePath={basePath} searchParams={{}} />}
    </div>
  );
}

export function AttributionBlock({ a, slug, perLabel = "SMTP accepted" }: { a: AttributedOrders; slug: string | null; perLabel?: string }) {
  if (!a.available) return <p className="text-sm text-muted-foreground">Email-attributed orders: not available. {a.reason}</p>;
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-4">
        <Stat label="Attributed orders" value={n(a.orders)} />
        <Stat label="Attributed revenue" value={a.revenue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} hint="Order totals of attributed orders that still count as sales." />
        <Stat label="Revenue / recipient" value={a.revenuePerRecipient === null ? "—" : a.revenuePerRecipient.toFixed(2)} hint={`Attributed revenue ÷ ${perLabel}.`} />
        <Stat label="Order rate" value={formatRate(a.conversionRate)} hint={`Attributed orders ÷ ${perLabel}.`} />
      </div>
      <p className="text-xs text-muted-foreground">First-party attribution (last visit with utm_medium=email{slug ? `, utm_campaign=${slug}` : ""}). {METRIC_DEFINITIONS.attributedOrders}</p>
    </div>
  );
}

type G = { sessions?: number; transactions?: number; purchaseRevenue?: number; events?: Record<string, { count: number; users: number }>; note?: string };
export function Ga4Block({ snap }: { snap: Ga4Snapshot }) {
  if (!snap) return <p className="text-sm text-muted-foreground">No GA4 report loaded yet. Use “Refresh from GA4” (needs the GA4 Data API credentials on the server).</p>;
  const m = snap.metrics as G;
  const ev = m.events ?? {};
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <Stat label="Sessions" value={n(m.sessions ?? 0)} />
        <Stat label="Product views" value={n(ev.view_item?.count ?? 0)} hint="view_item events" />
        <Stat label="Add to cart" value={n(ev.add_to_cart?.count ?? 0)} hint="add_to_cart events" />
        <Stat label="Begin checkout" value={n(ev.begin_checkout?.count ?? 0)} hint="begin_checkout events" />
        <Stat label="Purchases" value={n(m.transactions ?? 0)} hint="GA4 transactions" />
        <Stat label="GA4 revenue" value={(m.purchaseRevenue ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} hint="GA4 purchase revenue (item revenue after discounts, property currency). Differs from order totals." />
      </div>
      <p className="text-xs text-muted-foreground">Fetched {new Date(snap.fetchedAt).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })} for {snap.rangeFrom.slice(0, 10)} – {snap.rangeTo.slice(0, 10)}. {m.note}</p>
    </div>
  );
}

export function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return <Card><CardContent className="space-y-3 p-4"><h2 className="font-heading text-lg">{title}</h2>{children}</CardContent></Card>;
}

export function BackLink() {
  return <Link href="/admin/email-marketing/analytics" className="text-sm text-primary hover:underline">← All e-mail analytics</Link>;
}
