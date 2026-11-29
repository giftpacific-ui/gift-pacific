import { NextResponse } from "next/server";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe-config";
import { RECOVERY_LINK_PREFIX } from "@/lib/email/recovery-link";
import { getSession } from "@/lib/auth/current-user";
import { resolveCartRecovery } from "@/server/services/cart-recovery.service";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/**
 * Target of the link in an abandoned-cart reminder. It verifies the signed, expiring token, then (see cart-recovery.service) sends the cart's owner to /cart with a
 * fixed outcome code, or an unauthenticated visitor to the normal login that returns here. It signs nobody in and modifies no cart. Every redirect target is built
 * here from fixed paths and the configured origin; nothing from the request is used. An invalid, expired or foreign link gets one plain 404.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const config = readUnsubscribeConfig();
  const notValid = () => new NextResponse("This link is not valid, has expired, or belongs to another account. Sign in with the account that received the e-mail.", { status: 404, headers: HEADERS });
  if (!config.ok) return notValid();

  const session = await getSession();
  const result = await resolveCartRecovery(token, session ? { userId: session.sub } : null);
  if (result.kind === "invalid") return notValid();
  if (result.kind === "login") {
    const login = new URL("/login", config.origin);
    login.searchParams.set("redirect", `${RECOVERY_LINK_PREFIX}${token}`); // token already passed verification: only [A-Za-z0-9_.-]
    return NextResponse.redirect(login, { status: 302, headers: HEADERS });
  }
  const cart = new URL("/cart", config.origin);
  cart.searchParams.set("recovery", result.outcome);
  return NextResponse.redirect(cart, { status: 302, headers: HEADERS });
}
