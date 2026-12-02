import type { Metadata } from "next";
import Link from "next/link";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminRecipientHistory } from "@/server/services/admin-email-analytics.service";
import { Pagination } from "@/components/shared/pagination";
import { BackLink } from "@/features/admin/email-analytics/metric-views";

export const metadata: Metadata = { title: "Recipient history · Email marketing · Admin" };
export const dynamic = "force-dynamic";

type SP = { source?: string; status?: string; from?: string; to?: string; q?: string; page?: string; campaignId?: string };
const when = (v: string | null) => (v ? new Date(v).toLocaleString("en-GB", { timeZone: "Asia/Dhaka", dateStyle: "short", timeStyle: "short" }) : "—");

export default async function RecipientHistoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const admin = await requireAdmin();
  const sp = await searchParams;
  const r = await adminRecipientHistory(admin.id, sp);
  if (!r.ok) return <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{r.message}</p>;
  return (
    <div className="space-y-6">
      <BackLink />
      <div>
        <h1 className="font-heading text-2xl">Recipient delivery history</h1>
        <p className="text-sm text-muted-foreground">
          One row per e-mail. “Verified bounce” is not available with the current SMTP provider: a FAILED row is a failed SMTP attempt, never a bounce. Opens and clicks are request counts, not proof a person read the e-mail.
        </p>
      </div>
      <form method="get" className="grid gap-3 rounded-md border p-4 sm:grid-cols-6">
        <label className="text-sm">Type<select name="source" defaultValue={r.source} className="mt-1 w-full rounded-md border bg-background px-2 py-1.5"><option value="CAMPAIGNS">Campaigns</option><option value="ABANDONED_CART">Abandoned cart (P13)</option><option value="INCOMPLETE_CHECKOUT">Incomplete checkout (P14)</option></select></label>
        <label className="text-sm">Status<select name="status" defaultValue={sp.status ?? ""} className="mt-1 w-full rounded-md border bg-background px-2 py-1.5"><option value="">Any</option>{["PENDING", "QUEUED", "SENT", "FAILED", "SKIPPED"].map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label className="text-sm">From<input type="date" name="from" defaultValue={sp.from ?? ""} className="mt-1 w-full rounded-md border bg-background px-2 py-1.5" /></label>
        <label className="text-sm">To<input type="date" name="to" defaultValue={sp.to ?? ""} className="mt-1 w-full rounded-md border bg-background px-2 py-1.5" /></label>
        <label className="text-sm sm:col-span-2">Recipient e-mail<input type="search" name="q" defaultValue={sp.q ?? ""} maxLength={200} className="mt-1 w-full rounded-md border bg-background px-2 py-1.5" /></label>
        <div className="sm:col-span-6"><button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground">Apply filters</button> <Link href="/admin/email-marketing/analytics/recipients" className="ml-2 text-sm text-primary hover:underline">Reset</Link></div>
      </form>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-left text-xs uppercase text-muted-foreground"><th className="py-2 pr-3">Recipient</th><th className="pr-3">E-mail</th><th className="pr-3">Status</th><th className="pr-3">Queued</th><th className="pr-3">SMTP accepted</th><th className="pr-3">Failure / skip</th><th className="pr-3">Bounce</th><th className="pr-3">Opens (raw / flagged)</th><th className="pr-3">Clicks (raw / flagged)</th><th>Unsubscribed</th></tr></thead>
          <tbody>
            {r.rows.length === 0 && <tr><td colSpan={10} className="py-6 text-center text-muted-foreground">No e-mails match.</td></tr>}
            {r.rows.map((x) => (
              <tr key={x.id} className="border-b align-top last:border-0">
                <td className="py-2 pr-3">{x.email}</td><td className="pr-3">{x.typeLabel}</td><td className="pr-3">{x.status}</td><td className="pr-3">{when(x.queuedAt)}</td><td className="pr-3">{when(x.sentAt)}</td>
                <td className="pr-3">{x.failureReason ?? x.skipReason ?? "—"}</td><td className="pr-3 text-muted-foreground">Not available</td>
                <td className="pr-3 tabular-nums">{x.opens.raw} / {x.opens.flagged}<div className="text-xs text-muted-foreground">last {when(x.opens.last)} · pixel request</div></td>
                <td className="pr-3 tabular-nums">{x.clicks.raw} / {x.clicks.flagged}<div className="text-xs text-muted-foreground">last {when(x.clicks.last)} · tracked link</div></td>
                <td>{x.unsubscribedAt ? `Yes, ${when(x.unsubscribedAt)}` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">{r.total.toLocaleString("en-US")} e-mails · page {r.page} of {r.pageCount}. “Unsubscribed” is contact level: the contact unsubscribed after this e-mail was sent.</p>
      <Pagination page={r.page} pageCount={r.pageCount} basePath="/admin/email-marketing/analytics/recipients" searchParams={{ source: sp.source, status: sp.status, from: sp.from, to: sp.to, q: sp.q, campaignId: sp.campaignId }} />
    </div>
  );
}
