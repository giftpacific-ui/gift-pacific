/**
 * Secure cart-recovery links (P13). PURE: no database, no network. Server-side only like the rest of src/lib/email.
 *
 *   token = base64url("<eventKey>|<expiresAtSeconds>") + "." + base64url(HMAC-SHA256(secret, "giftpacific:cart-recovery:v1\n" + payload))
 *
 *  - UNFORGEABLE: without the secret (the existing EMAIL_UNSUBSCRIBE_SECRET, domain-separated by the context string, so an unsubscribe
 *    token can never be replayed here or the other way round) a valid token cannot be computed.
 *  - EXPIRING: a link stops working after RECOVERY_LINK_TTL_DAYS.
 *  - HARMLESS: the link grants NO access to anything. Its route only verifies the token and redirects to the fixed path /cart (the
 *    customer's own session decides what the cart shows). There is no redirect target in the URL, so no open redirect, and the
 *    address of the customer never appears in it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { UNSUBSCRIBE_SECRET_MIN_LENGTH, type UnsubscribeConfig } from "@/lib/email/unsubscribe-config";

export const RECOVERY_LINK_PREFIX = "/cart/recover/";
export const RECOVERY_LINK_TTL_DAYS = 30;
const CONTEXT = "giftpacific:cart-recovery:v1";
const EVENT_KEY = /^ac:[A-Za-z0-9_-]{1,64}:\d{1,16}$/;
const TOKEN = /^[A-Za-z0-9_-]{8,300}\.[A-Za-z0-9_-]{43}$/;

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(`${CONTEXT}\n${payload}`).digest("base64url");

/** The absolute recovery URL for one abandonment, or null for an unusable key/secret. */
export function createRecoveryUrl(config: Extract<UnsubscribeConfig, { ok: true }>, eventKey: string, now: Date): string | null {
  if (typeof eventKey !== "string" || !EVENT_KEY.test(eventKey)) return null;
  if (typeof config.secret !== "string" || config.secret.length < UNSUBSCRIBE_SECRET_MIN_LENGTH) return null;
  const expires = Math.floor(now.getTime() / 1000) + RECOVERY_LINK_TTL_DAYS * 86_400;
  const payload = `${eventKey}|${expires}`;
  return `${config.origin}${RECOVERY_LINK_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}.${sign(config.secret, payload)}`;
}

export type RecoveryTokenCheck = { ok: true; eventKey: string; cartId: string } | { ok: false; reason: "malformed" | "bad_signature" | "expired" };

export function verifyRecoveryToken(secret: string, token: unknown, now: Date): RecoveryTokenCheck {
  if (typeof token !== "string" || !TOKEN.test(token) || typeof secret !== "string" || secret.length < UNSUBSCRIBE_SECRET_MIN_LENGTH) return { ok: false, reason: "malformed" };
  const [body, sig] = token.split(".");
  const payload = Buffer.from(body, "base64url").toString("utf8");
  const expected = Buffer.from(sign(secret, payload), "utf8");
  const given = Buffer.from(sig, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad_signature" };
  const [eventKey, exp] = payload.split("|");
  if (!EVENT_KEY.test(eventKey ?? "") || !/^\d{1,12}$/.test(exp ?? "")) return { ok: false, reason: "malformed" };
  if (Number(exp) * 1000 < now.getTime()) return { ok: false, reason: "expired" };
  return { ok: true, eventKey, cartId: eventKey.split(":")[1] };
}
