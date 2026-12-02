import type { Metadata } from "next";
import Link from "next/link";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminEmailTrackingDiagnostics, type TableCheck } from "@/server/services/admin-email-tracking-diagnostics.service";
import { SectionCard, Stat } from "@/features/admin/email-analytics/metric-views";

export const metadata: Metadata = { title: "Tracking diagnostics · Email marketing · Admin" };
export const dynamic = "force-dynamic";

const n = (v: number | null) => (v === null ? "Unavailable" : v.toLocaleString("en-US"));
const yesNo = (v: boolean | null) => (v === null ? "n/a" : v ? "On" : "Off");
const table = (t: TableCheck) => (t.available ? "Available" : `Missing or unreadable${t.dbCode || t.sqlState ? ` (${[t.dbCode, t.sqlState].filter(Boolean).join(" / ")})` : ""}`);

export default async function EmailTrackingDiagnosticsPage() {
  const admin = await requireAdmin();
  const r = await adminEmailTrackingDiagnostics(admin.id);
  if (!r.ok) return <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{r.message}</p>;
  const c = r.config;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-heading text-2xl">Tracking diagnostics</h1>
        <p className="text-sm text-muted-foreground">
          A read-only check of e-mail open/click tracking. It shows whether things are configured and present, never a secret, token, database address or recipient.
          It does not prove that opens or clicks work: only a real e-mail test does. <Link href="/admin/email-marketing/analytics" className="text-primary hover:underline">← E-mail analytics</Link>
        </p>
      </div>
      <SectionCard title="Configuration (this server)">
        <div className="grid gap-2 sm:grid-cols-4">
          <Stat label="Tracking secret" value={c.secret} hint="EMAIL_TRACKING_SECRET: valid / missing / weak / reused. The value is never shown." />
          <Stat label="Public base URL" value={c.baseUrl} hint="NEXT_PUBLIC_APP_URL, validated for this environment." />
          <Stat label="Tracking would be applied" value={c.trackingActive ? "Yes" : "No"} hint="Whether a campaign e-mail sent now gets the pixel and tracking links." />
          <Stat label="Environment" value={c.environment} />
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <Stat label="Open pixel" value={yesNo(c.opens)} hint="EMAIL_TRACK_OPENS (on unless set to false)" />
          <Stat label="Click tracking" value={yesNo(c.clicks)} hint="EMAIL_TRACK_CLICKS (on unless set to false)" />
          <Stat label="Recovery e-mails" value={yesNo(c.recovery)} hint="EMAIL_TRACK_RECOVERY (on unless set to false)" />
        </div>
      </SectionCard>
      <SectionCard title="Public address used in e-mails">
        <div className="grid gap-2 sm:grid-cols-3">
          <Stat label="Host" value={r.origin.host ?? "Invalid"} hint="The pixel and tracking links point at this host." />
          <Stat label="Protocol" value={r.origin.https === null ? "n/a" : r.origin.https ? "https" : "http"} />
          <Stat label="Reachable by recipients" value={r.origin.publicHttps ? "Looks public (https)" : "No: not public https"} hint="A localhost or http address cannot be loaded by a recipient's mail app." />
        </div>
      </SectionCard>
      <SectionCard title="Database tables">
        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-5">
          <Stat label="Tracked messages" value={table(r.tables.trackedMessage)} />
          <Stat label="Tracked links" value={table(r.tables.trackedLink)} />
          <Stat label="Tracking events" value={table(r.tables.trackingEvent)} />
          <Stat label="Rollup" value={table(r.tables.trackingRollup)} />
          <Stat label="Campaign UTM slug column" value={table(r.tables.campaignUtmSlugColumn)} />
        </div>
      </SectionCard>
      <SectionCard title="What has been recorded (all time, live events)">
        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Tracked messages" value={n(r.trackedMessages)} hint="E-mails sent with a pixel / tracking links prepared." />
          <Stat label="Tracked links" value={n(r.trackedLinks)} />
          <Stat label="Open events" value={n(r.events.open)} />
          <Stat label="Click events" value={n(r.events.click)} />
          <Stat label="Campaigns with a UTM slug" value={n(r.campaignsWithUtmSlug)} />
          <Stat label="Newest tracked message (UTC)" value={r.lastTrackedMessageAt ? r.lastTrackedMessageAt.slice(0, 16).replace("T", " ") : "None"} />
        </div>
        <p className="text-xs text-muted-foreground">
          Newest event (UTC): {r.lastEventAt ? r.lastEventAt.slice(0, 16).replace("T", " ") : "none"}. Checked {r.checkedAt.slice(0, 16).replace("T", " ")} UTC.
          Zero tracked messages with a valid configuration means e-mails sent so far were sent without tracking (sent before it was configured, or preparation failed: see the server log for the code <code>email_tracking.diag</code>).
        </p>
      </SectionCard>
    </div>
  );
}
