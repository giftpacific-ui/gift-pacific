import "server-only";
import { prisma } from "@/lib/db/prisma";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe-config";
import { verifyCheckoutRecoveryToken } from "@/lib/email/checkout-recovery-link";
import { INCOMPLETE_CHECKOUT_STEP } from "@/lib/email/incomplete-checkout-recovery-rules";
import { hasOrderSinceCheckout } from "@/server/services/incomplete-checkout-guard.service";

type Db = typeof prisma;
type Env = Record<string, string | undefined>;

/**
 * What the link in an incomplete-checkout reminder does (P14). It is deliberately SMALLER than the abandoned-cart link: a saved checkout is only a snapshot of what
 * the customer typed, and this code never turns that snapshot back into a cart.
 *
 *  1. the signed token must verify and be unexpired (verifyCheckoutRecoveryToken: its own domain-separated HMAC context; an abandoned-cart token is refused);
 *  2. the token's checkout must be one we actually e-mailed (a RecoveryEmail row of kind INCOMPLETE_CHECKOUT for that event key, QUEUED or SENT) and linked to that record;
 *  3. nobody is signed in automatically. A saved checkout of a signed-in customer needs that customer: without a session the visitor is sent to the normal login,
 *     which returns to this same link; a different signed-in customer gets the same answer as an invalid link (no hint that the checkout exists);
 *  4. nothing is written, replaced, merged or reconstructed: the visitor is sent to /cart with a fixed code, and /cart shows whatever cart the visitor's own
 *     session or browser holds. Guests: a guest's cart lives in a cookie of the browser where it was built, so on another browser or device the cart may be empty
 *     and the saved checkout is NOT copied across (the e-mail says so, and so does the notice on /cart).
 *
 *       checkout_resume - the checkout is still open and untouched by an order: continue from the visitor's own cart
 *       checkout_ended  - it was completed, expired, withdrawn or removed: the notice says only that it is no longer open
 *
 * The result holds only a fixed path and a fixed code: no user input is ever used as a redirect target, and nothing about the customer is returned.
 */
export const CHECKOUT_RECOVERY_OUTCOMES = ["checkout_resume", "checkout_ended"] as const;
export type CheckoutRecoveryOutcome = (typeof CHECKOUT_RECOVERY_OUTCOMES)[number];
export type CheckoutRecoveryResult = { kind: "invalid" } | { kind: "login" } | { kind: "cart"; outcome: CheckoutRecoveryOutcome };

export async function resolveCheckoutRecovery(token: unknown, session: { userId: string } | null, opts: { db?: Db; now?: Date; env?: Env } = {}): Promise<CheckoutRecoveryResult> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const config = readUnsubscribeConfig(opts.env ?? process.env);
  if (!config.ok) return { kind: "invalid" };
  const check = verifyCheckoutRecoveryToken(config.secret, token, now);
  if (!check.ok) return { kind: "invalid" };

  const rec = await db.recoveryEmail.findFirst({ where: { eventKey: check.eventKey, step: INCOMPLETE_CHECKOUT_STEP, kind: "INCOMPLETE_CHECKOUT" }, select: { status: true, incompleteCheckoutId: true } });
  if (!rec || (rec.status !== "SENT" && rec.status !== "QUEUED")) return { kind: "invalid" }; // never e-mailed (or skipped / failed): not a link we issued
  if (rec.incompleteCheckoutId !== null && rec.incompleteCheckoutId !== check.checkoutId) return { kind: "invalid" };

  const ic = rec.incompleteCheckoutId
    ? await db.incompleteCheckout.findUnique({ where: { id: check.checkoutId }, select: { status: true, orderId: true, userId: true, email: true, phone: true, phoneNorm: true, checkoutKey: true, createdAt: true } })
    : null;
  if (!ic) return { kind: "cart", outcome: "checkout_ended" }; // withdrawn, purged: nothing to say about it

  // A saved checkout of a signed-in customer belongs to that customer.
  if (ic.userId) {
    if (!session) return { kind: "login" };
    if (session.userId !== ic.userId) return { kind: "invalid" };
  }
  if (ic.status !== "ACTIVE" || ic.orderId) return { kind: "cart", outcome: "checkout_ended" };
  if (await hasOrderSinceCheckout(db, ic)) return { kind: "cart", outcome: "checkout_ended" };
  return { kind: "cart", outcome: "checkout_resume" };
}
