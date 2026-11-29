"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/current-user";
import { toUserMessage } from "@/lib/errors";
import { adminRunIncompleteCheckoutCleanup } from "@/server/services/incomplete-checkout.service";
import { adminListEligibleCheckoutIds, adminSendIncompleteCheckoutReminders } from "@/server/services/incomplete-checkout-email.service";

export async function runIncompleteCheckoutCleanupAction(): Promise<{ success: boolean; message: string }> {
  await requireAdmin();
  try {
    const r = await adminRunIncompleteCheckoutCleanup();
    revalidatePath("/admin/incomplete-checkouts");
    return { success: true, message: `${r.expired} expired, ${r.purged} deleted.` };
  } catch {
    return { success: false, message: "Cleanup failed. Please try again." };
  }
}

/**
 * P14: the admin-triggered reminder actions. Each requires an authenticated ADMIN first and the service checks the admin again. Only ids (and the idle period) come
 * from the browser; the service re-derives every record and re-checks consent / suppression / orders. One awaited, bounded run of the existing queue worker per
 * click (the page declares maxDuration = 60). Nothing here schedules, polls or retries by itself.
 */
export type CheckoutActionResult<T extends object = object> = ({ success: true; message: string } & T) | { success: false; message: string; code?: string };

export async function sendIncompleteCheckoutRemindersAction(checkoutIds: unknown, hours: unknown, templateId?: unknown): Promise<CheckoutActionResult<{ queued: number; sent: number; waiting: number; skipped: { checkoutId: string; reason: string; label: string }[] }>> {
  const admin = await requireAdmin();
  try {
    const res = await adminSendIncompleteCheckoutReminders(admin.id, { checkoutIds, hours, templateId });
    if (!res.ok) return { success: false, message: res.message, code: res.code };
    revalidatePath("/admin/incomplete-checkouts/reminders");
    revalidatePath("/admin/email-marketing/queue");
    return { success: true, message: res.message, queued: res.queued, sent: res.delivery?.sent ?? 0, waiting: res.delivery?.waiting ?? 0, skipped: res.skipped };
  } catch (error) {
    return { success: false, message: toUserMessage(error, "The reminders could not be sent. Check the checkouts before trying again.", "incomplete-checkout.send") };
  }
}

/** Read-only: the ids of the eligible checkouts for the current period and search, for "Select all eligible". Sends nothing; the send action checks every record again. */
export async function selectEligibleCheckoutsAction(hours: unknown, search: unknown): Promise<CheckoutActionResult<{ ids: string[]; eligible: number; limit: number }>> {
  const admin = await requireAdmin();
  try {
    const res = await adminListEligibleCheckoutIds(admin.id, { hours, search });
    if (!res.ok) return { success: false, message: res.message, code: res.code };
    return { success: true, message: `${res.eligible} eligible checkout(s).`, ids: res.ids, eligible: res.eligible, limit: res.limit };
  } catch (error) {
    return { success: false, message: toUserMessage(error, "The eligible checkouts could not be listed.", "incomplete-checkout.select") };
  }
}
