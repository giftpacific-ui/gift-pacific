"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { refreshGa4SnapshotAction } from "@/server/actions/admin-email-analytics.actions";

/** Fetches the campaign-level GA4 report on demand (no schedule). Shows the fixed, secret-free message when GA4 is not configured or refuses. */
export function RefreshGa4Button({ scopeKey }: { scopeKey: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => start(async () => {
        setError(null);
        const res = await refreshGa4SnapshotAction(scopeKey);
        if (res.success) { toast.success("GA4 figures refreshed."); router.refresh(); } else { setError(res.message); toast.error("GA4 figures were not refreshed."); }
      })}>{pending ? "Refreshing…" : "Refresh from GA4"}</Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
