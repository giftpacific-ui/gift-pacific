import type { Metadata } from "next";
import Link from "next/link";
import { ABANDONED_PERIODS, parseAbandonedHours } from "@/server/services/abandoned-cart.service";
import { formatDate, formatPrice, cn } from "@/lib/utils";
import { CART_LIST_FILTERS, listAdminAbandonedCarts, listReminderHistory, parseCartListFilter, type CartListFilter } from "@/server/services/abandoned-cart-email.service";
import { listEmailTemplates } from "@/server/services/email-template.service";
import { AbandonedCartList } from "@/features/admin/email-queue/abandoned-cart-list";
import { Badge } from "@/components/ui/badge";
import { EMAIL_MANUAL_MAX_CARTS } from "@/lib/email/queue-policy";

export const metadata: Metadata = { title: "Abandoned carts · Admin" };
// "Send reminders" is a server action that runs inside this page's function: the Hobby limit declared here bounds it. (A literal, as Next.js requires; keep it equal to the request budget in src/lib/email/queue-policy.ts.)
export const maxDuration = 60;

const label = (h: number) => (h < 24 ? `${h}h` : `${h / 24} day${h === 24 ? "" : "s"}`);
const FILTER_LABEL: Record<CartListFilter, string> = { all: "All", eligible: "Eligible", not_eligible: "Not eligible", guest: "Guests", pending: "Pending", sent: "Sent", failed: "Failed", skipped: "Skipped" };
const HISTORY_FILTERS = ["all", "pending", "sent", "failed", "skipped"] as const;
const when = (d: Date | null) => (d ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(d) : "—");

type SP = { hours?: string; page?: string; q?: string; filter?: string; hstatus?: string; hpage?: string };

export default async function AbandonedCartsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const hours = parseAbandonedHours(sp.hours);
  const filter = parseCartListFilter(sp.filter);
  const q = (sp.q ?? "").trim().slice(0, 100);
  const hstatus = (HISTORY_FILTERS as readonly string[]).includes(sp.hstatus ?? "") ? (sp.hstatus as string) : "all";

  const [{ carts, total, page, pageCount, pageSize }, history, recovery, marketing] = await Promise.all([
    listAdminAbandonedCarts({ hours, filter, search: q, page: Number(sp.page) || 1 }),
    listReminderHistory({ status: hstatus, page: Number(sp.hpage) || 1 }),
    listEmailTemplates({ category: "RECOVERY", isActive: true, pageSize: 50 }),
    listEmailTemplates({ category: "MARKETING", isActive: true, pageSize: 50 }),
  ]);
  const templates = [recovery, marketing].flatMap((r) => (r.ok ? r.items : [])).map((t) => ({ id: t.id, name: t.name }));

  const href = (over: Partial<SP>) => {
    const p = new URLSearchParams();
    const merged: SP = { hours: String(hours), q, filter, hstatus, page: sp.page, hpage: sp.hpage, ...over };
    for (const [k, v] of Object.entries(merged)) if (v !== undefined && v !== "" && !(k === "filter" && v === "all") && !(k === "hstatus" && v === "all")) p.set(k, String(v));
    return `/admin/abandoned-carts?${p.toString()}`;
  };
  const pill = (active: boolean) => cn("rounded-full border px-3 py-1 text-sm", active ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-secondary");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-heading text-2xl">Abandoned carts</h1>
        <p className="text-sm text-muted-foreground">
          Carts that still contain items and have had no activity for the chosen time. Customers who placed an order afterwards are left out. Nothing is sent to customers unless you select carts and click &quot;Send reminders&quot;: only customers with valid marketing consent are mailed, and nothing is detected or sent in the background.
        </p>
      </div>

      <form method="get" action="/admin/abandoned-carts" className="flex flex-wrap items-center gap-2" role="search">
        <input type="hidden" name="hours" value={hours} />
        {filter !== "all" && <input type="hidden" name="filter" value={filter} />}
        <input name="q" defaultValue={q} maxLength={100} placeholder="Search customer name or e-mail" aria-label="Search customer name or e-mail" className="h-9 w-64 rounded-md border border-border bg-background px-3 text-sm" />
        <button type="submit" className="h-9 rounded-md border border-border px-3 text-sm hover:bg-secondary">Search</button>
        {q && <Link href={href({ q: "", page: undefined })} className="text-sm text-primary hover:underline">Clear search</Link>}
      </form>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="No activity for">
        <span className="text-sm text-muted-foreground">No activity for</span>
        {ABANDONED_PERIODS.map((h) => <Link key={h} href={href({ hours: String(h), page: undefined })} className={pill(hours === h)}>{label(h)}</Link>)}
      </div>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Show">
        <span className="text-sm text-muted-foreground">Show</span>
        {CART_LIST_FILTERS.map((f) => <Link key={f} href={href({ filter: f, page: undefined })} className={pill(filter === f)}>{FILTER_LABEL[f]}</Link>)}
      </div>

      {carts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No abandoned carts match.</p>
      ) : (
        <AbandonedCartList
          key={`${hours}|${filter}|${q}`}
          hours={hours}
          search={q}
          selectionLimit={EMAIL_MANUAL_MAX_CARTS}
          templates={templates}
          carts={carts.map((cart) => ({
            id: cart.id, customer: cart.customer, lastActivityLabel: formatDate(cart.lastActivity), itemCount: cart.itemCount, valueLabel: formatPrice(cart.estimatedValue), items: cart.items,
            state: { kind: cart.state.kind, label: cart.state.label, status: cart.state.kind === "reminded" ? cart.state.status : undefined },
          }))}
        />
      )}
      <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="text-muted-foreground" aria-live="polite">
          {total === 0 ? "0 matching carts" : `Showing ${(page - 1) * pageSize + 1}–${(page - 1) * pageSize + carts.length} of ${total} matching cart${total === 1 ? "" : "s"}`} · Page {page} of {pageCount}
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
        <p className="text-sm text-muted-foreground">One row per reminder. Pending reminders are sent by the next explicit click (Retry on the Send queue page); nothing retries by itself.</p>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="History status">
          {HISTORY_FILTERS.map((s) => <Link key={s} href={href({ hstatus: s, hpage: undefined })} className={pill(hstatus === s)}>{s === "all" ? "All" : s[0].toUpperCase() + s.slice(1)}</Link>)}
        </div>
        {history.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No reminders yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/70">
            <table className="w-full text-left text-sm">
              <thead className="bg-secondary/50 text-xs uppercase text-muted-foreground"><tr><th className="p-2">Customer</th><th className="p-2">Status</th><th className="p-2">Queued</th><th className="p-2">Sent</th><th className="p-2">Details</th></tr></thead>
              <tbody>
                {history.rows.map((r) => (
                  <tr key={r.id} className="border-t border-border/60">
                    <td className="p-2">{r.customerName ? `${r.customerName} · ` : ""}{r.customerEmail}</td>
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
