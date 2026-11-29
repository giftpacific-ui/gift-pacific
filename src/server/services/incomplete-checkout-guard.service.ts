import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { normalizeContactEmail } from "@/lib/email/marketing";
import { crossKindWindowWhere, RECOVERY_CROSS_KIND_WINDOW_HOURS, RECOVERY_SEND_BLOCK, RECOVERY_SEND_CLAIM_STALE_MS, type RecoverySendBlock } from "@/lib/email/recovery-rules";
import { orderMatchWhere } from "@/lib/email/incomplete-checkout-recovery-rules";

type Db = typeof prisma;
type Kind = "ABANDONED_CART" | "INCOMPLETE_CHECKOUT";

/**
 * Shared safety checks of the two recovery e-mails (abandoned cart P13, incomplete checkout P14). Read-only: nothing here writes, queues or sends.
 */

/**
 * Cross-kind duplicate guard. True when `contactId` already has a recovery e-mail of the OTHER kind that is queued / pending / sent (never skipped or failed:
 * those did not reach the customer) inside the 72-hour window. The window counts from WHEN THE E-MAIL HAPPENED, not from when its row was created: a SENT
 * reminder from `sentAt`, a PENDING / QUEUED one from `queuedAt` (see recoveryWindowAnchor); the same rule serves enqueue, pre-SMTP and the admin lists.
 * `sentOnly` is used right before SMTP: two reminders that are both still queued must not block each other (that would send neither); only one that actually
 * went out blocks the other. An unreadable answer counts as "recently reminded" (fail closed).
 */
export async function hasRecentOtherKindRecovery(db: Db, input: { contactId: string; kind: Kind; now: Date; sentOnly?: boolean; excludeId?: string }): Promise<boolean> {
  try {
    const since = new Date(input.now.getTime() - RECOVERY_CROSS_KIND_WINDOW_HOURS * 3_600_000);
    const other: Kind = input.kind === "ABANDONED_CART" ? "INCOMPLETE_CHECKOUT" : "ABANDONED_CART";
    const hit = await db.recoveryEmail.findFirst({
      where: { contactId: input.contactId, kind: other, ...crossKindWindowWhere(since, Boolean(input.sentOnly)), ...(input.excludeId ? { id: { not: input.excludeId } } : {}) } as never,
      select: { id: true },
    });
    return hit !== null;
  } catch {
    return true;
  }
}

/**
 * True when a recovery e-mail of the OTHER kind to this contact is being sent RIGHT NOW: its worker passed the pre-SMTP gate and stamped `sendClaimedAt`, and the
 * row is still QUEUED (not yet SENT/FAILED). A claim older than the queue's stale window is a crashed worker and does not count. Fails closed.
 *
 * CLOCK: freshness is decided by the PostgreSQL clock alone (`clock_timestamp()`, the real current time, in UTC like every Prisma DateTime column), and the
 * 5-minute window is applied inside the database. This function deliberately takes NO `now`: neither the Local PC's nor Vercel's clock can make another
 * worker's active claim look expired (or a dead one look fresh). Keep the SQL in step with tests/integration/recovery-claim.postgres.test.ts.
 */
export async function hasOtherKindSendInFlight(db: Db, input: { contactId: string; kind: Kind }): Promise<boolean> {
  try {
    const other: Kind = input.kind === "ABANDONED_CART" ? "INCOMPLETE_CHECKOUT" : "ABANDONED_CART";
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT r."id" FROM "RecoveryEmail" r
      WHERE r."contactId" = ${input.contactId}
        AND r."kind" = ${other}::"RecoveryEmailKind"
        AND r."status" = 'QUEUED'::"EmailDeliveryStatus"
        AND r."sendClaimedAt" >= (clock_timestamp() AT TIME ZONE 'UTC') - (${RECOVERY_SEND_CLAIM_STALE_MS}::double precision * interval '1 millisecond')
      LIMIT 1`;
    return rows.length > 0;
  } catch {
    return true;
  }
}

/**
 * DATABASE-LEVEL mutual exclusion between P13 and P14 for ONE contact: a transaction-scoped PostgreSQL advisory lock (the same `pg_advisory_xact_lock(hashtext())`
 * pattern the gateway-refund, COD and campaign-name code uses). Every cross-kind "check, then write" runs under it, so two workers (Local PC and Vercel alike,
 * each on its own connection) can never both pass the check for the same contact. Released automatically when the transaction ends. Must be called INSIDE a
 * transaction, before the check it protects; it blocks only other transactions for the SAME contact. It is not an in-memory mutex.
 */
export async function lockContactForRecovery(tx: Pick<Db, "$executeRaw">, contactId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`recovery-contact:${contactId}`}))`;
}

export type RecoveryClaim = "claimed" | "other_kind_recent" | "other_kind_sending" | "not_queued";

/**
 * Right before SMTP, atomically (one transaction, under the contact's advisory lock): re-check that no recovery e-mail of the other kind was SENT inside the window
 * and none is being sent right now, and only then stamp this row's `sendClaimedAt`. The claim is what the OTHER worker sees while this one is talking to the SMTP
 * server: the lock itself cannot be held across SMTP, the claim row can. So exactly one of two concurrent P13 / P14 sends goes out; the other is not sent.
 * Two reminders that are merely queued never claim, so they never block each other. Throws (-> the worker retries, nothing is sent) when the database cannot answer.
 *
 * CLOCK: `sendClaimedAt` is written with the PostgreSQL clock (`clock_timestamp()`, taken at the write itself, so a wait for the contact lock is not counted as claim
 * age), and the in-flight check above reads the same clock. `input.now` is used ONLY for the 72-hour "sent inside the window" check, never for the 5-minute claim.
 */
export async function claimRecoverySend(db: Db, input: { id: string; contactId: string; kind: Kind; now: Date }): Promise<RecoveryClaim> {
  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    const t = tx as unknown as Db;
    await lockContactForRecovery(t, input.contactId);
    if (await hasRecentOtherKindRecovery(t, { contactId: input.contactId, kind: input.kind, now: input.now, sentOnly: true })) return "other_kind_recent";
    if (await hasOtherKindSendInFlight(t, { contactId: input.contactId, kind: input.kind })) return "other_kind_sending";
    const claimed = await t.$executeRaw`
      UPDATE "RecoveryEmail"
      SET "sendClaimedAt" = (clock_timestamp() AT TIME ZONE 'UTC'), "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "id" = ${input.id} AND "status" = 'QUEUED'::"EmailDeliveryStatus"`;
    return claimed === 1 ? "claimed" : "not_queued";
  }, { timeout: 10_000, maxWait: 5_000 });
}

/** Drops this job's send claim (the job went back to PENDING for a retry, or finished). Never throws. */
export async function releaseRecoverySendClaim(jobId: string, db: Db): Promise<void> {
  try {
    await db.recoveryEmail.updateMany({ where: { emailJobId: jobId, sendClaimedAt: { not: null } } as never, data: { sendClaimedAt: null } as never });
  } catch {
    // The claim expires on its own (RECOVERY_SEND_CLAIM_STALE_MS).
  }
}

/** Has an order been placed that matches this saved checkout (user, e-mail, phone or checkout key)? Fails closed: an unreadable answer counts as "ordered". */
export async function hasOrderSinceCheckout(db: Db, rec: { userId: string | null; email: string | null; phoneNorm: string | null; phone?: string | null; checkoutKey: string | null; createdAt: Date }): Promise<boolean> {
  const where = orderMatchWhere(rec);
  if (!where) return false;
  try {
    return (await db.order.count({ where: where as never })) > 0;
  } catch {
    return true;
  }
}

export type CheckoutStillValid = { ok: true } | { ok: false; code: RecoverySendBlock };

/**
 * Right before SMTP: is the saved checkout this reminder was queued for still the same, open, untouched checkout? Checks, in order: the record still exists (a
 * customer who unticked "save my progress", or a purged record, is gone), it is still ACTIVE and not linked to an order, its saved e-mail is still the address the
 * job is going to, the customer has not touched it since the reminder was queued, and no order matches it. Anything else = not sent.
 */
export async function verifyCheckoutStillRecoverable(db: Db, rec: { incompleteCheckoutId: string | null; queuedAt: Date | null; createdAt: Date }, jobEmail: string): Promise<CheckoutStillValid> {
  const B = RECOVERY_SEND_BLOCK;
  if (!rec.incompleteCheckoutId) return { ok: false, code: B.checkoutNotFound };
  const ic = await db.incompleteCheckout.findUnique({
    where: { id: rec.incompleteCheckoutId },
    select: { status: true, orderId: true, expiredAt: true, email: true, phone: true, phoneNorm: true, userId: true, checkoutKey: true, createdAt: true, lastActivityAt: true },
  });
  if (!ic) return { ok: false, code: B.checkoutNotFound };
  if (ic.status !== "ACTIVE" || ic.orderId || ic.expiredAt) return { ok: false, code: B.checkoutNotOpen };
  const saved = ic.email ? normalizeContactEmail(ic.email) : null;
  const target = normalizeContactEmail(jobEmail);
  if (!saved || !saved.ok || !target.ok || saved.email !== target.email) return { ok: false, code: B.checkoutEmailChanged };
  const queuedAt = rec.queuedAt ?? rec.createdAt;
  if (!(ic.lastActivityAt instanceof Date) || ic.lastActivityAt.getTime() > queuedAt.getTime()) return { ok: false, code: B.checkoutActiveAgain };
  if (await hasOrderSinceCheckout(db, ic)) return { ok: false, code: B.checkoutOrdered };
  return { ok: true };
}
