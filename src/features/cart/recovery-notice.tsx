"use client";

import { useSearchParams } from "next/navigation";

const MESSAGES: Record<string, string> = {
  restored: "Welcome back — your items are in your cart, ready when you are.",
  partial: "Welcome back — your cart is restored, but some items are no longer available (marked below).",
  changed: "Welcome back — your cart has changed since that reminder, so this is your current cart.",
  ordered: "You have already ordered since leaving this cart. Anything still here is shown below.",
  empty: "That cart no longer has any items.",
  checkout_resume: "Welcome back — if you started this checkout on this device or in your account, your cart is below and you can continue. On a different browser or device your cart may be empty: a saved checkout is never copied across.",
  checkout_ended: "That checkout is no longer open (it was completed, expired or removed). Anything in your cart is shown below.",
};

/** Shows the fixed outcome of a cart-recovery link (/cart?recovery=<code>). Only known codes are shown, and only as text. */
export function RecoveryNotice() {
  const code = useSearchParams().get("recovery");
  const message = code && Object.prototype.hasOwnProperty.call(MESSAGES, code) ? MESSAGES[code] : null;
  return message ? <p role="status" className="mb-6 rounded-[3px] bg-secondary p-3 text-sm">{message}</p> : null;
}
