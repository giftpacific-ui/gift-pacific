import { NextResponse } from "next/server";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe-config";
import { CHECKOUT_RECOVERY_LINK_PREFIX } from "@/lib/email/checkout-recovery-link";
import { readRecoveryUtm } from "@/lib/email/tracking";
import { getSession } from "@/lib/auth/current-user";
import { resolveCheckoutRecovery } from "@/server/services/checkout-recovery.service";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/**
 * Target of the link in an incomplete-checkout reminder. It verifies the signed, expiring token (its own signing context), then (see checkout-recovery.service)
 * sends the visitor to /cart with a fixed outcome code, or an unauthenticated visitor to the normal login that returns here when the saved checkout belongs to a
 * signed-in customer. It signs nobody in, writes nothing and never rebuilds a cart. Every redirect target is built here from fixed paths and the configured origin;
 * nothing from the request is used EXCEPT the fixed utm set of a tracked recovery link (readRecoveryUtm: source=email, medium=email, this reminder's campaign constant, a
 * utm_content of the form h<8 hex>), forwarded unchanged so GA4 and the first-party attribution can credit the visit; nothing else is ever copied. An invalid, expired, foreign or wrong-kind link gets one plain 404.
 */
export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const config = readUnsubscribeConfig();
  const notValid = () => new NextResponse("This link is not valid, has expired, or belongs to another account. Sign in with the account that received the e-mail.", { status: 404, headers: HEADERS });
  if (!config.ok) return notValid();

  const utm = readRecoveryUtm(new URL(req.url).searchParams, "INCOMPLETE_CHECKOUT");
  const session = await getSession();
  const result = await resolveCheckoutRecovery(token, session ? { userId: session.sub } : null);
  if (result.kind === "invalid") return notValid();
  if (result.kind === "login") {
    const login = new URL("/login", config.origin);
    // The validated utm allowlist travels INSIDE the post-login redirect path (/login itself is never tracked and is not given any utm), so it survives password and OAuth login.
    const back = utm.length ? `?${new URLSearchParams(utm).toString()}` : "";
    login.searchParams.set("redirect", `${CHECKOUT_RECOVERY_LINK_PREFIX}${token}${back}`); // token already passed verification: only [A-Za-z0-9_.-]; utm is the exact allowlist from readRecoveryUtm
    return NextResponse.redirect(login, { status: 302, headers: HEADERS });
  }
  const cart = new URL("/cart", config.origin);
  cart.searchParams.set("recovery", result.outcome);
  for (const [k, v] of utm) cart.searchParams.set(k, v);
  return NextResponse.redirect(cart, { status: 302, headers: HEADERS });
}
