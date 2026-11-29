/**
 * Secure incomplete-checkout recovery links (P14). PURE: no database, no network. Server-side only like the rest of src/lib/email.
 *
 *   token = base64url("<eventKey>|<expiresAtSeconds>") + "." + base64url(HMAC-SHA256(secret, "giftpacific:checkout-recovery:v1\n" + payload))
 *
 * A SEPARATE signing context from the abandoned-cart link (recovery-link.ts, "giftpacific:cart-recovery:v1") and from the unsubscribe tokens:
 *  - a cart-recovery (P13) token fails here (its payload is an "ac:" key signed under another context), and a checkout token fails there: neither can be replayed
 *    as the other, and neither can be replayed as an unsubscribe token;
 *  - only "ic:<id>" event keys are accepted;
 *  - EXPIRING (CHECKOUT_RECOVERY_LINK_TTL_DAYS) and UNFORGEABLE without the secret (the existing EMAIL_UNSUBSCRIBE_SECRET);
 *  - HARMLESS: the link grants no access to anything and carries no address or personal data. Its route verifies the token and redirects to the fixed path /cart.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { UNSUBSCRIBE_SECRET_MIN_LENGTH, type UnsubscribeConfig } from "@/lib/email/unsubscribe-config";

export const CHECKOUT_RECOVERY_LINK_PREFIX = "/checkout/recover/";
export const CHECKOUT_RECOVERY_LINK_TTL_DAYS = 30;
const CONTEXT = "giftpacific:checkout-recovery:v1";
const EVENT_KEY = /^ic:[A-Za-z0-9_-]{1,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{8,300}\.[A-Za-z0-9_-]{43}$/;

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(`${CONTEXT}\n${payload}`).digest("base64url");

/** The absolute recovery URL for one incomplete checkout, or null for an unusable key/secret. */
export function createCheckoutRecoveryUrl(config: Extract<UnsubscribeConfig, { ok: true }>, eventKey: string, now: Date): string | null {
  if (typeof eventKey !== "string" || !EVENT_KEY.test(eventKey)) return null;
  if (typeof config.secret !== "string" || config.secret.length < UNSUBSCRIBE_SECRET_MIN_LENGTH) return null;
  const expires = Math.floor(now.getTime() / 1000) + CHECKOUT_RECOVERY_LINK_TTL_DAYS * 86_400;
  const payload = `${eventKey}|${expires}`;
  return `${config.origin}${CHECKOUT_RECOVERY_LINK_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}.${sign(config.secret, payload)}`;
}

export type CheckoutRecoveryTokenCheck = { ok: true; eventKey: string; checkoutId: string } | { ok: false; reason: "malformed" | "bad_signature" | "expired" };

export function verifyCheckoutRecoveryToken(secret: string, token: unknown, now: Date): CheckoutRecoveryTokenCheck {
  if (typeof token !== "string" || !TOKEN.test(token) || typeof secret !== "string" || secret.length < UNSUBSCRIBE_SECRET_MIN_LENGTH) return { ok: false, reason: "malformed" };
  const [body, sig] = token.split(".");
  const payload = Buffer.from(body, "base64url").toString("utf8");
  const expected = Buffer.from(sign(secret, payload), "utf8");
  const given = Buffer.from(sig, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad_signature" };
  const [eventKey, exp] = payload.split("|");
  if (!EVENT_KEY.test(eventKey ?? "") || !/^\d{1,12}$/.test(exp ?? "")) return { ok: false, reason: "malformed" };
  if (Number(exp) * 1000 < now.getTime()) return { ok: false, reason: "expired" };
  return { ok: true, eventKey, checkoutId: eventKey.slice(3) };
}
