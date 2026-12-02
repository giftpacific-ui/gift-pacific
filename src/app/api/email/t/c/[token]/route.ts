import { NextResponse } from "next/server";
import { isSafeDestination, readTrackingConfig, verifyTrackingToken } from "@/lib/email/tracking";
import { logTrackingDiagnostic, routeReasonForOutcome } from "@/lib/email/tracking-diagnostics";
import { recordTrackingEvent } from "@/server/services/email-tracking.service";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };

/**
 * Click-tracking redirect (P15). The URL carries only a signed token naming the recipient and the stored link row; the destination is read from that row, so it
 * cannot be edited, and it is re-validated (https, this store's origin, no credentials) right before the redirect: this route can never be an open redirect.
 * A forged / altered / re-typed token gets one plain 404 and nothing is stored. A failed analytics write never strands the visitor: the redirect still happens.
 */
export async function GET(request: Request, ctx: { params: Promise<{ token: string }> }) {
  const notValid = () => new NextResponse("This link is not valid.", { status: 404, headers: HEADERS });
  const { token } = await ctx.params;
  const cfg = readTrackingConfig();
  // P15d: fixed reason codes only (never the token, the secret or any request data); responses are unchanged.
  if (!cfg.ok) { logTrackingDiagnostic("click", cfg.reason); return notValid(); }
  const verified = verifyTrackingToken(cfg.secret, "click", token);
  if (!verified || !verified.linkId) { logTrackingDiagnostic("click", "token_invalid"); return notValid(); }

  const outcome = await recordTrackingEvent({ type: "click", subject: verified.subject, linkId: verified.linkId, userAgent: request.headers.get("user-agent") });
  if (!outcome.recorded) { const reason = routeReasonForOutcome(outcome.reason); if (reason) logTrackingDiagnostic("click", reason); }
  const destination = outcome.destination ?? null;
  if (isSafeDestination(destination, { origin: cfg.origin, nodeEnv: cfg.nodeEnv })) return NextResponse.redirect(destination, { status: 302, headers: HEADERS });
  // A valid signature but no usable stored destination (row removed, subject unknown): send the visitor to the shop's home page, never anywhere else.
  return NextResponse.redirect(`${cfg.origin}/`, { status: 302, headers: HEADERS });
}
