"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/current-user";
import { adminRefreshGa4Snapshot } from "@/server/services/admin-email-ga4.service";

/** "Refresh from GA4" button. Requires an authenticated ADMIN (and the service re-checks it). Only the scope key comes from the browser; it is validated by the service. */
export async function refreshGa4SnapshotAction(scopeKey: unknown): Promise<{ success: true } | { success: false; message: string }> {
  const admin = await requireAdmin();
  const res = await adminRefreshGa4Snapshot(admin.id, scopeKey);
  if (!res.ok) return { success: false, message: res.message };
  revalidatePath("/admin/email-marketing/analytics");
  return { success: true };
}
