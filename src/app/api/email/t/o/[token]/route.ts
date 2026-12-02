import { NextResponse } from "next/server";
import { TRANSPARENT_GIF, readTrackingConfig, verifyTrackingToken } from "@/lib/email/tracking";
import { logTrackingDiagnostic, routeReasonForOutcome } from "@/lib/email/tracking-diagnostics";
import { recordTrackingEvent } from "@/server/services/email-tracking.service";

export const dynamic = "force-dynamic";

const HEADERS = {
  "Content-Type": "image/gif",
  "Cache-Control": "private, no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
  "Content-Length": String(TRANSPARENT_GIF.length),
};

/**
 * Open-tracking pixel (P15). ALWAYS answers with the same 1x1 GIF, whatever the token is, so nothing about a token's validity leaks and a broken or forged
 * request can never show a broken image. An event is stored only for a validly signed token while open tracking is configured. The request is one HTTP fetch of
 * an image: it is not proof that a person read the e-mail (image proxies and privacy features fetch it too; see tracking.ts classifyOrigin and the analytics page).
 */
export async function GET(request: Request, ctx: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await ctx.params;
    const cfg = readTrackingConfig();
    // P15d: a fixed reason code is logged when nothing is stored (never the token, the secret or any request data). The response is the same GIF either way.
    if (!cfg.ok) logTrackingDiagnostic("open", cfg.reason);
    else if (!cfg.opens) logTrackingDiagnostic("open", "opens_disabled");
    else {
      const verified = verifyTrackingToken(cfg.secret, "open", token);
      if (!verified) logTrackingDiagnostic("open", "token_invalid");
      else {
        const outcome = await recordTrackingEvent({ type: "open", subject: verified.subject, linkId: null, userAgent: request.headers.get("user-agent") });
        if (!outcome.recorded) { const reason = routeReasonForOutcome(outcome.reason); if (reason) logTrackingDiagnostic("open", reason); }
      }
    }
  } catch {
    // Analytics must never break the image.
  }
  return new NextResponse(new Uint8Array(TRANSPARENT_GIF), { status: 200, headers: HEADERS });
}
