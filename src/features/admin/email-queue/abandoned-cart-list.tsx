"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { selectEligibleCartsAction, sendAbandonedCartRemindersAction } from "@/server/actions/admin-email-queue.actions";

export type AbandonedCartRow = {
  id: string;
  customer: { name: string; email: string; phone: string | null } | null;
  lastActivityLabel: string;
  itemCount: number;
  valueLabel: string;
  items: { name: string; variant: string | null; quantity: number; unavailable: boolean }[];
  /** eligible: can be selected. Everything else is shown with its reason. */
  state: { kind: "eligible" | "not_eligible" | "guest" | "reminded"; label: string; status?: string };
};

const statusVariant = (s?: string) => (s === "SENT" ? "success" : s === "FAILED" ? "destructive" : "secondary");

/**
 * Abandoned carts with checkboxes (one, several, this page, or all eligible) and one explicit "Send reminders" button. The browser sends only the selected cart ids,
 * the period and an optional template id; the server re-derives every cart, re-checks consent and suppression, queues the reminder on the existing e-mail queue and
 * sends ONE bounded batch while this page waits. Only eligible carts can be selected. Nothing is detected or sent unless this button is clicked.
 */
export function AbandonedCartList({ carts, hours, search, selectionLimit, templates }: { carts: AbandonedCartRow[]; hours: number; search: string; selectionLimit: number; templates: { id: string; name: string }[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [templateId, setTemplateId] = useState("");
  const [pending, start] = useTransition();
  const busy = useRef(false);
  const selectable = (c: AbandonedCartRow) => c.state.kind === "eligible";
  const pageEligible = carts.filter(selectable);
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
        const res = await selectEligibleCartsAction(hours, search);
        if (!res.success) { toast.error(res.message); return; }
        setSelected(new Set(res.ids));
        toast.message(res.eligible > res.ids.length ? `${res.eligible} eligible carts; the newest ${res.ids.length} are selected (the limit of one send). Send, then select again for the rest.` : `${res.ids.length} eligible cart(s) selected.`, { duration: 8000 });
      } finally { busy.current = false; }
    });
  }
  function send() {
    if (busy.current || selected.size === 0) return;
    if (!confirm(`Send reminder e-mails for ${selected.size} cart(s) now?\n\nOnly customers with valid marketing consent who are not suppressed are mailed; everyone else is skipped. A limited batch is sent while this page waits; anything not reached stays Pending on the Send queue page. Nothing is sent in the background.`)) return;
    busy.current = true;
    start(async () => {
      try {
        const res = await sendAbandonedCartRemindersAction([...selected], hours, templateId || undefined);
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
            <input type="checkbox" checked={allOnPage} disabled={pending || pageEligible.length === 0} onChange={togglePage} aria-label="Select all eligible carts on this page" />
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
        {carts.map((cart) => (
          <li key={cart.id} className="space-y-2 rounded-xl border border-border/70 bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" checked={selected.has(cart.id)} disabled={!selectable(cart) || pending} onChange={() => toggle(cart.id)}
                  aria-label={cart.customer ? `Select the cart of ${cart.customer.email}` : "Guest carts cannot be mailed"} />
                {cart.customer ? `${cart.customer.name} · ${cart.customer.email}` : "Guest visitor"}
              </label>
              <p className="text-xs text-muted-foreground">{cart.itemCount} item{cart.itemCount === 1 ? "" : "s"} · about {cart.valueLabel} · last activity {cart.lastActivityLabel}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={cart.state.kind === "eligible" ? "outline" : cart.state.kind === "reminded" ? statusVariant(cart.state.status) : "secondary"}>
                {cart.state.kind === "reminded" ? `Reminder ${cart.state.label.toLowerCase()}` : cart.state.kind === "eligible" ? "Eligible" : cart.state.label}
              </Badge>
              {cart.customer?.phone && <span className="text-xs text-muted-foreground">{cart.customer.phone}</span>}
            </div>
            <ul className="text-sm text-muted-foreground">
              {cart.items.map((item, i) => (
                <li key={i}>{item.quantity}× {item.name}{item.variant ? ` — ${item.variant}` : ""}{item.unavailable ? " (no longer available)" : ""}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
