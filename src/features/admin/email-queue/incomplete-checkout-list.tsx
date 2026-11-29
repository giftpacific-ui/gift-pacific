"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { selectEligibleCheckoutsAction, sendIncompleteCheckoutRemindersAction } from "@/server/actions/admin-incomplete-checkout.actions";

export type IncompleteCheckoutRow = {
  id: string;
  contact: { name: string | null; email: string | null; phone: string | null; kind: "customer" | "guest" };
  lastActivityLabel: string;
  itemCount: number;
  valueLabel: string;
  items: { name: string; variant: string | null; quantity: number; unavailable: boolean }[];
  /** eligible: can be selected. Everything else is shown with its reason. */
  state: { kind: "eligible" | "not_eligible" | "no_email" | "reminded"; label: string; status?: string };
};

const statusVariant = (s?: string) => (s === "SENT" ? "success" : s === "FAILED" ? "destructive" : "secondary");

/**
 * Saved incomplete checkouts with checkboxes (one, several, this page, or all eligible) and one explicit "Send reminders" button. The browser sends only the selected
 * record ids, the period and an optional template id; the server re-derives every record, re-checks marketing consent, suppression and orders, queues the reminder on
 * the existing e-mail queue and sends ONE bounded batch while this page waits. Only eligible records can be selected. Nothing is detected or sent unless this button
 * is clicked.
 */
export function IncompleteCheckoutList({ checkouts, hours, search, selectionLimit, templates }: { checkouts: IncompleteCheckoutRow[]; hours: number; search: string; selectionLimit: number; templates: { id: string; name: string }[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [templateId, setTemplateId] = useState("");
  const [pending, start] = useTransition();
  const busy = useRef(false);
  const selectable = (c: IncompleteCheckoutRow) => c.state.kind === "eligible";
  const pageEligible = checkouts.filter(selectable);
  const allOnPage = pageEligible.length > 0 && pageEligible.every((c) => selected.has(c.id));

  function toggle(id: string) {
    setSelected((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else if (next.size < selectionLimit) next.add(id); return next; });
  }
  function togglePage() {
    setSelected((cur) => {
      if (allOnPage) { const next = new Set(cur); pageEligible.forEach((c) => next.delete(c.id)); return next; }
      const next = new Set(cur);
      for (const c of pageEligible) if (next.size < selectionLimit) next.add(c.id);
      return next;
    });
  }
  function selectAllEligible() {
    if (busy.current) return;
    busy.current = true;
    start(async () => {
      try {
        const res = await selectEligibleCheckoutsAction(hours, search);
        if (!res.success) { toast.error(res.message); return; }
        setSelected(new Set(res.ids));
        toast.message(res.eligible > res.ids.length ? `${res.eligible} eligible checkouts; the newest ${res.ids.length} are selected (the limit of one send). Send, then select again for the rest.` : `${res.ids.length} eligible checkout(s) selected.`, { duration: 8000 });
      } finally { busy.current = false; }
    });
  }
  function send() {
    if (busy.current || selected.size === 0) return;
    if (!confirm(`Send reminder e-mails for ${selected.size} checkout(s) now?\n\nOnly addresses with valid marketing consent who are not suppressed are mailed; everyone else is skipped. Saving a checkout is not marketing consent. A limited batch is sent while this page waits; anything not reached stays Pending on the Send queue page. Nothing is sent in the background.`)) return;
    busy.current = true;
    start(async () => {
      try {
        const res = await sendIncompleteCheckoutRemindersAction([...selected], hours, templateId || undefined);
        if (res.success) {
          toast.success(res.message, { duration: 12000 });
          if (res.skipped.length) toast.message(`Skipped: ${[...new Set(res.skipped.map((s) => s.label))].join("; ")}`, { duration: 12000 });
          setSelected(new Set()); router.refresh();
        } else toast.error(res.message);
      } finally { busy.current = false; }
    });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={allOnPage} disabled={pending || pageEligible.length === 0} onChange={togglePage} aria-label="Select all eligible checkouts on this page" />
            This page
          </label>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={selectAllEligible}>Select all eligible</Button>
          {selected.size > 0 && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setSelected(new Set())}>Clear</Button>}
          <p className="text-muted-foreground" aria-live="polite">{selected.size} selected (at most {selectionLimit} per click)</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} disabled={pending} aria-label="E-mail template" className="h-9 rounded-md border border-border bg-background px-2 text-sm">
            <option value="">Standard reminder</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <Button type="button" size="sm" disabled={pending || selected.size === 0} onClick={send}><Send /> {pending ? "Working…" : "Send reminders"}</Button>
        </div>
      </div>
      <ul className="space-y-3">
        {checkouts.map((c) => (
          <li key={c.id} className="space-y-2 rounded-xl border border-border/70 bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" checked={selected.has(c.id)} disabled={!selectable(c) || pending} onChange={() => toggle(c.id)}
                  aria-label={c.contact.email ? `Select the checkout of ${c.contact.email}` : "Checkouts without an e-mail address cannot be mailed"} />
                {c.contact.name ? `${c.contact.name} · ` : ""}{c.contact.email ?? c.contact.phone ?? "No contact"}
              </label>
              <p className="text-xs text-muted-foreground">{c.itemCount} item{c.itemCount === 1 ? "" : "s"} · about {c.valueLabel} · last activity {c.lastActivityLabel}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={c.state.kind === "eligible" ? "outline" : c.state.kind === "reminded" ? statusVariant(c.state.status) : "secondary"}>
                {c.state.kind === "reminded" ? `Reminder ${c.state.label.toLowerCase()}` : c.state.kind === "eligible" ? "Eligible" : c.state.label}
              </Badge>
              <span className="text-xs text-muted-foreground">{c.contact.kind === "customer" ? "Signed-in customer" : "Guest"}</span>
              {c.contact.email && c.contact.phone && <span className="text-xs text-muted-foreground">{c.contact.phone}</span>}
            </div>
            <ul className="text-sm text-muted-foreground">
              {c.items.map((item, i) => (
                <li key={i}>{item.quantity}× {item.name}{item.variant ? ` — ${item.variant}` : ""}{item.unavailable ? " (no longer available)" : ""}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
