import { DeliveryBlock, EngagementBlock, LinksTable, AttributionBlock, Ga4Block, SectionCard, BackLink } from "@/features/admin/email-analytics/metric-views";
import { RefreshGa4Button } from "@/features/admin/email-analytics/refresh-ga4-button";
import type { ReportResult } from "@/server/services/admin-email-analytics.service";

export function ReportView({ r, basePath }: { r: Extract<ReportResult, { ok: true }>; basePath: string }) {
  return (
    <div className="space-y-6">
      <BackLink />
      <div>
        <h1 className="font-heading text-2xl">{r.title}</h1>
        <p className="text-sm text-muted-foreground">
          {r.status ? `Status: ${r.status}. ` : ""}{r.utmCampaign ? `utm_campaign: ${r.utmCampaign}. ` : "No utm_campaign yet. "}
          {r.kind !== "CAMPAIGN" && `${r.trackedMessages.toLocaleString("en-US")} reminder(s) were sent with tracking: only those carry tracked links, and attribution covers only visits through them. `}
          Read-only report: it never sends, retries or changes anything.
        </p>
      </div>
      <SectionCard title="Delivery"><DeliveryBlock d={r.delivery} /></SectionCard>
      <SectionCard title="Opens and clicks"><EngagementBlock c={r.counts} e={r.engagement} />
        {r.kind === "CAMPAIGN" && <p className="text-sm">Unsubscribed since send (contact level): <strong>{r.unsubscribedSince ?? "—"}</strong>. It does not prove the unsubscribe came from this e-mail.</p>}
      </SectionCard>
      <SectionCard title="Link performance"><LinksTable links={r.links} basePath={basePath} /></SectionCard>
      <SectionCard title="Orders and revenue (first-party)"><AttributionBlock a={r.attributed} slug={r.utmCampaign} perLabel={r.kind === "CAMPAIGN" ? "SMTP accepted" : "reminders sent with tracking"} /></SectionCard>
      <SectionCard title="Website activity (GA4 Data API)"><Ga4Block snap={r.ga4} /><RefreshGa4Button scopeKey={r.scopeKey} /></SectionCard>
    </div>
  );
}
