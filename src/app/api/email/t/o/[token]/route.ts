import { NextResponse } from "next/server";
import { TRANSPARENT_GIF, readTrackingConfig, verifyTrackingToken } from "@/lib/email/tracking";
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
    if (cfg.ok && cfg.opens) {
      const verified = verifyTrackingToken(cfg.secret, "open", token);
      if (verified) await recordTrackingEvent({ type: "open", subject: verified.subject, linkId: null, userAgent: request.headers.get("user-agent") });
    }
  } catch {
    // Analytics must never break the image.
  }
  return new NextResponse(new Uint8Array(TRANSPARENT_GIF), { status: 200, headers: HEADERS });
}
