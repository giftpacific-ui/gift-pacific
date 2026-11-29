import "server-only";
import { prisma } from "@/lib/db/prisma";
import { abandonedCartEventKey } from "@/lib/email/marketing";
import { ABANDONED_CART_STEP } from "@/lib/email/recovery-rules";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe-config";
import { verifyRecoveryToken } from "@/lib/email/recovery-link";

type Db = typeof prisma;
type Env = Record<string, string | undefined>;

/**
 * What the link in an abandoned-cart reminder does (P13). It uses the EXISTING cart system: a signed-in customer's cart is the Cart row of that user (Cart.userId),
 * so the abandoned items are that customer's own persisted cart. "Recovering" therefore means safely reconnecting the RIGHT customer to it; nothing is copied,
 * merged or overwritten here, and no second cart system exists.
 *
 *  1. the signed token must verify and be unexpired (verifyRecoveryToken, domain-separated HMAC);
 *  2. the token's abandonment must be one we actually e-mailed (a RecoveryEmail row for that event key, QUEUED or SENT; SKIPPED/FAILED never reached the customer);
 *  3. nobody is signed in automatically. Without a customer session the visitor is sent to the normal login, which returns to this same link; the login already
 *     merges any guest cart of that browser into the customer's cart, additively;
 *  4. only the cart's OWNER may continue. Any other signed-in customer gets the same answer as an invalid link (no hint that the cart exists);
 *  5. the cart is never modified. The owner is sent to /cart with a fixed outcome code telling what state the cart is in now:
 *       restored  - the cart still holds the abandoned items: they are in the customer's cart, ready for checkout
 *       changed   - the customer used the cart after the reminder: their CURRENT cart is shown untouched (never replaced by the old one)
 *       ordered   - the customer ordered after leaving the cart
 *       empty     - the cart no longer has items
 *       partial   - restored, but some items are no longer available (the cart page flags them)
 *
 * The result holds only a fixed path and a fixed code: no user input is ever used as a redirect target.
 */
export const RECOVERY_OUTCOMES = ["restored", "partial", "changed", "ordered", "empty"] as const;
export type RecoveryOutcome = (typeof RECOVERY_OUTCOMES)[number];
export type RecoveryResult = { kind: "invalid" } | { kind: "login" } | { kind: "cart"; outcome: RecoveryOutcome };

export async function resolveCartRecovery(token: unknown, session: { userId: string } | null, opts: { db?: Db; now?: Date; env?: Env } = {}): Promise<RecoveryResult> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const config = readUnsubscribeConfig(opts.env ?? process.env);
  if (!config.ok) return { kind: "invalid" };
  const check = verifyRecoveryToken(config.secret, token, now);
  if (!check.ok) return { kind: "invalid" };

  const rec = await db.recoveryEmail.findFirst({ where: { eventKey: check.eventKey, step: ABANDONED_CART_STEP, kind: "ABANDONED_CART" }, select: { status: true, cartId: true } });
  if (!rec || (rec.status !== "SENT" && rec.status !== "QUEUED") || rec.cartId !== check.cartId) return { kind: "invalid" };

  // Not signed in: never sign anybody in here. The normal login returns to this link.
  if (!session) return { kind: "login" };

  const cart = await db.cart.findUnique({ where: { id: check.cartId }, select: { id: true, userId: true } });
  if (!cart || !cart.userId || cart.userId !== session.userId) return { kind: "invalid" }; // missing cart, guest cart, or somebody else's: indistinguishable

  // Orders come FIRST: a completed checkout empties the cart, so "no items" must not hide the normal "ordered" case. The abandonment time is the one inside the
  // verified, signed event key ("ac:<cartId>:<last activity in epoch ms>"), not anything read back from a cart that checkout may have emptied.
  const abandonedAt = new Date(Number(check.eventKey.split(":")[2]));
  if (Number.isNaN(abandonedAt.getTime())) return { kind: "invalid" };
  if ((await db.order.count({ where: { userId: session.userId, createdAt: { gte: abandonedAt } } })) > 0) return { kind: "cart", outcome: "ordered" };

  const items = await db.cartItem.findMany({ where: { cartId: cart.id }, select: { updatedAt: true, product: { select: { status: true } } } });
  const rows = items as { updatedAt: Date; product: { status: string } }[];
  if (rows.length === 0) return { kind: "cart", outcome: "empty" }; // no order since: the cart was emptied by hand
  const last = rows.reduce<Date | null>((m, i) => (m === null || i.updatedAt > m ? i.updatedAt : m), null);
  if (!last) return { kind: "cart", outcome: "empty" };

  if (abandonedCartEventKey(cart.id, last) !== check.eventKey) {
    // The cart was used again after the reminder (and no order followed it): show the current cart untouched.
    return { kind: "cart", outcome: "changed" };
  }
  return { kind: "cart", outcome: rows.some((i) => i.product.status !== "ACTIVE") ? "partial" : "restored" };
}
