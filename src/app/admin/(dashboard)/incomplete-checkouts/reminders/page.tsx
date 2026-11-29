import type { Metadata } from "next";
import Link from "next/link";
import { ABANDONED_PERIODS, parseAbandonedHours } from "@/server/services/abandoned-cart.service";
import { formatDate, formatPrice, cn } from "@/lib/utils";
import { CHECKOUT_LIST_FILTERS, listAdminCheckoutsForReminders, listCheckoutReminderHistory, parseCheckoutListFilter, type CheckoutListFilter } from "@/server/services/incomplete-checkout-email.service";
import { requireAdmin } from "@/lib/auth/current-user";
import { listEmailTemplates } from "@/server/services/email-template.service";
import { IncompleteCheckoutList } from "@/features/admin/email-queue/incomplete-checkout-list";
import { Badge } from "@/components/ui/badge";
import { EMAIL_MANUAL_MAX_CARTS } from "@/lib/email/queue-policy";

export const metadata: Metadata = { title: "Checkout reminders · Admin" };
// "Send reminders" is a server action that runs inside this page's function: the Hobby limit declared here bounds it. (A literal, as Next.js requires; keep it equal to the request budget in src/lib/email/queue-policy.ts.)
export const maxDuration = 60;

const label = (h: number) => (h < 24 ? `${h}h` : `${h / 24} day${h === 24 ? "" : "s"}`);
const FILTER_LABEL: Record<CheckoutListFilter, string> = { all: "All", eligible: "Eligible", not_eligible: "Not eligible", no_email: "No e-mail", pending: "Pending", sent: "Sent", failed: "Failed", skipped: "Skipped" };
const HISTORY_FILTERS = ["all", "pending", "sent", "failed", "skipped"] as const;
const when = (d: Date | null) => (d ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(d) : "—");

type SP = { hours?: string; page?: string; q?: string; filter?: string; hstatus?: string; hpage?: string };

export default async function CheckoutRemindersPage({ searchParams }: { searchParams: Promise<SP> }) {
  await requireAdmin();
  const sp = await searchParams;
  const hours = parseAbandonedHours(sp.hours);
  const filter = parseCheckoutListFilter(sp.filter);
  const q = (sp.q ?? "").trim().slice(0, 100);
  const hstatus = (HISTORY_FILTERS as readonly string[]).includes(sp.hstatus ?? "") ? (sp.hstatus as string) : "all";

  const [{ checkouts, total, page, pageCount, pageSize }, history, recovery, marketing] = await Promise.all([
    listAdminCheckoutsForReminders({ hours, filter, search: q, page: Number(sp.page) || 1 }),
    listCheckoutReminderHistory({ status: hstatus, page: Number(sp.hpage) || 1 }),
    listEmailTemplates({ category: "RECOVERY", isActive: true, pageSize: 50 }),
    listEmailTemplates({ category: "MARKETING", isActive: true, pageSize: 50 }),
  ]);
  const templates = [recovery, marketing].flatMap((r) => (r.ok ? r.items : [])).map((t) => ({ id: t.id, name: t.name }));

  const href = (over: Partial<SP>) => {
    const p = new URLSearchParams();
    const merged: SP = { hours: String(hours), q, filter, hstatus, page: sp.page, hpage: sp.hpage, ...over };
    for (const [k, v] of Object.entries(merged)) if (v !== undefined && v !== "" && !(k === "filter" && v === "all") && !(k === "hstatus" && v === "all")) p.set(k, String(v));
    return `/admin/incomplete-checkouts/reminders?${p.toString()}`;
  };
  const pill = (active: boolean) => cn("rounded-full border px-3 py-1 text-sm", active ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-secondary");

  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm"><Link href="/admin/incomplete-checkouts" className="text-primary hover:underline">← All incomplete checkouts</Link></p>
        <h1 className="font-heading text-2xl">Checkout reminders</h1>
        <p className="text-sm text-muted-foreground">
          Saved checkouts that are still open and have had no activity for the chosen time. Checkouts that match an order (same customer account, e-mail, phone or checkout) are left out.
          Nothing is sent unless you select checkouts and click &quot;Send reminders&quot;. Saving a checkout is <strong>not</strong> marketing consent: only addresses that already
          have a valid marketing consent and are not suppressed are mailed, and nothing is detected or sent in the background. Guests who open the link on another browser or device may
          see an empty cart: a saved checkout is never copied into a cart.
        </p>
      </div>

      <form method="get" action="/admin/incomplete-checkouts/reminders" className="flex flex-wrap items-center gap-2" role="search">
        <input type="hidden" name="hours" value={hours} />
        {filter !== "all" && <input type="hidden" name="filter" value={filter} />}
        <input name="q" defaultValue={q} maxLength={100} placeholder="Search name, e-mail or phone" aria-label="Search name, e-mail or phone" className="h-9 w-64 rounded-md border border-border bg-background px-3 text-sm" />
        <button type="submit" className="h-9 rounded-md border border-border px-3 text-sm hover:bg-secondary">Search</button>
        {q && <Link href={href({ q: "", page: undefined })} className="text-sm text-primary hover:underline">Clear search</Link>}
      </form>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="No activity for">
        <span className="text-sm text-muted-foreground">No activity for</span>
        {ABANDONED_PERIODS.map((h) => <Link key={h} href={href({ hours: String(h), page: undefined })} className={pill(hours === h)}>{label(h)}</Link>)}
      </div>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Show">
        <span className="text-sm text-muted-foreground">Show</span>
        {CHECKOUT_LIST_FILTERS.map((f) => <Link key={f} href={href({ filter: f, page: undefined })} className={pill(filter === f)}>{FILTER_LABEL[f]}</Link>)}
      </div>

      {checkouts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No incomplete checkouts match.</p>
      ) : (
        <IncompleteCheckoutList
          key={`${hours}|${filter}|${q}`}
          hours={hours}
          search={q}
          selectionLimit={EMAIL_MANUAL_MAX_CARTS}
          templates={templates}
          checkouts={checkouts.map((c) => ({
            id: c.id, contact: c.contact, lastActivityLabel: formatDate(c.lastActivity), itemCount: c.itemCount, valueLabel: formatPrice(c.estimatedTotal), items: c.items,
            state: { kind: c.state.kind, label: c.state.label, status: c.state.kind === "reminded" ? c.state.status : undefined },
          }))}
        />
      )}
      <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="text-muted-foreground" aria-live="polite">
          {total === 0 ? "0 matching checkouts" : `Showing ${(page - 1) * pageSize + 1}–${(page - 1) * pageSize + checkouts.length} of ${total} matching checkout${total === 1 ? "" : "s"}`} · Page {page} of {pageCount}
        </p>
        {pageCount > 1 && (
          <div className="flex items-center gap-3">
            {page > 1 ? <Link className="text-primary hover:underline" href={href({ page: undefined })}>« First</Link> : <span className="text-muted-foreground/50">« First</span>}
            {page > 1 ? <Link className="text-primary hover:underline" href={href({ page: String(page - 1) })}>← Previous</Link> : <span className="text-muted-foreground/50">← Previous</span>}
            {page < pageCount ? <Link className="text-primary hover:underline" href={href({ page: String(page + 1) })}>Next →</Link> : <span className="text-muted-foreground/50">Next →</span>}
            {page < pageCount ? <Link className="text-primary hover:underline" href={href({ page: String(pageCount) })}>Last »</Link> : <span className="text-muted-foreground/50">Last »</span>}
          </div>
        )}
      </nav>

      <section className="space-y-3" aria-labelledby="history-heading">
        <h2 id="history-heading" className="font-heading text-xl">Reminder history</h2>
        <p className="text-sm text-muted-foreground">One row per reminder (one per saved checkout). Pending reminders are sent by the next explicit click (Retry on the Send queue page); nothing retries by itself.</p>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="History status">
          {HISTORY_FILTERS.map((s) => <Link key={s} href={href({ hstatus: s, hpage: undefined })} className={pill(hstatus === s)}>{s === "all" ? "All" : s[0].toUpperCase() + s.slice(1)}</Link>)}
        </div>
        {history.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No reminders yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/70">
            <table className="w-full text-left text-sm">
              <thead className="bg-secondary/50 text-xs uppercase text-muted-foreground"><tr><th className="p-2">E-mail</th><th className="p-2">Status</th><th className="p-2">Queued</th><th className="p-2">Sent</th><th className="p-2">Details</th></tr></thead>
              <tbody>
                {history.rows.map((r) => (
                  <tr key={r.id} className="border-t border-border/60">
                    <td className="p-2">{r.customerEmail}</td>
                    <td className="p-2"><Badge variant={r.status === "SENT" ? "success" : r.status === "FAILED" ? "destructive" : "secondary"}>{r.statusLabel}</Badge></td>
                    <td className="p-2">{when(r.queuedAt ?? r.createdAt)}</td>
                    <td className="p-2">{when(r.sentAt)}</td>
                    <td className="p-2 text-muted-foreground">{r.detail ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {history.pageCount > 1 && (
          <nav aria-label="History pagination" className="flex items-center justify-between text-sm">
            {history.page > 1 ? <Link className="text-primary hover:underline" href={href({ hpage: String(history.page - 1) })}>← Previous</Link> : <span />}
            <span className="text-muted-foreground">Page {history.page} of {history.pageCount} · {history.total} reminders</span>
            {history.page < history.pageCount ? <Link className="text-primary hover:underline" href={href({ hpage: String(history.page + 1) })}>Next →</Link> : <span />}
          </nav>
        )}
      </section>
    </div>
  );
}
