/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P16A: the campaign-style deliverability probe. It drives the REAL services, in the real order, for every variant:
 *
 *   simple-test           adminSendSmtpTestEmail          (the fixed SMTP test body)
 *   template-test         adminSendTemplateTestEmail      (designer HTML, sample data, no List-Unsubscribe, no UTM, no tracking)
 *   campaign              template -> campaign -> audience -> dispatch -> queue worker -> consent/suppression gate -> List-Unsubscribe -> UTM + P15 tracking -> sendSmtpMail
 *   campaign-no-tracking  the same, with the P15 open pixel and click redirect switched off (UTM stays), to isolate what tracking changes
 *
 * SAFETY: it runs ONLY against an in-memory database (tests/setup/fake-db.ts). `assertInMemoryDb` refuses anything else, so it cannot read or write the production
 * database even if DATABASE_URL is set. Seed mailboxes get a consent row in that throw-away database only; nothing is created in any real consent, contact or suppression table.
 */
import { adminSaveEmailTemplate, adminSendTemplateTestEmail } from "@/server/services/email-template-designer.service";
import { createEmailCampaign, transitionEmailCampaignStatus } from "@/server/services/email-campaign.service";
import { prepareCampaignRecipients } from "@/server/services/email-campaign-recipient.service";
import { dispatchEmailCampaign } from "@/server/services/email-campaign-dispatch.service";
import { processEmailQueue } from "@/server/services/email-queue.service";
import { adminSendSmtpTestEmail } from "@/server/services/admin-smtp.service";
import { defaultDesign, type Design } from "@/lib/email-template-blocks";
import type { TransportFactory } from "@/lib/email/smtp";
import type { Variant } from "@/lib/email/deliverability";

type Env = Record<string, string | undefined>;
export type ProbeSend = { variant: Variant; to: string; smtp: "accepted" | "rejected"; subject: string | null; raw: string | null };
export type ProbeResult = { sends: ProbeSend[]; notes: string[] };

export function assertInMemoryDb(db: unknown): void {
  const installed = (globalThis as any).__TEST_DB__;
  if (!db || !installed || db !== installed || typeof (db as any).rows !== "function") {
    throw new Error("The deliverability probe runs only against the in-memory test database. Refusing to continue.");
  }
}

const ADMIN = "probe-admin";
async function seed(db: any, to: string[], now: Date) {
  if (!db.rows("user").some((u: any) => u.id === ADMIN)) db.insert("user", { id: ADMIN, email: "probe-admin@staff.invalid", name: "Probe admin", role: "ADMIN", isActive: true });
  for (const email of to) {
    if (db.rows("emailContact").some((c: any) => c.email === email)) continue;
    const local = email.split("@")[0];
    const contact = await db.emailContact.create({ data: { email, name: `${local[0].toUpperCase()}${local.slice(1)}`, source: "MANUAL" } });
    await db.marketingConsent.create({ data: { contactId: contact.id, source: "ADMIN_RECORDED", grantedAt: new Date(now.getTime() - 3 * 86_400_000) } });
  }
}

/** Wraps the transport so a structurally identical raw copy (same headers, MIME tree, bodies; Message-ID and Date are regenerated) is kept for the analysis. */
function capturing(base: TransportFactory | undefined, onMail: (mail: any) => void, nodemailerLoader: () => Promise<any>): TransportFactory {
  return (options) => {
    let real: any = null;
    const get = async () => (real ??= (base ?? ((o: Record<string, unknown>) => nodemailerLoader().then((n) => n.createTransport(o))) as any)(options));
    return {
      verify: async () => (await get()).verify(),
      close: () => { try { real?.close?.(); } catch { /* ignore */ } },
      sendMail: async (mail: any) => { const t = await get(); const info = await t.sendMail(mail); onMail(mail); return info; },
    } as any;
  };
}

async function rawOf(mail: any): Promise<string | null> {
  try {
    const nodemailer: any = await import("nodemailer");
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    return ((await t.sendMail(mail)) as any).message.toString();
  } catch { return null; }
}

export async function runCampaignStyleProbe(input: { db: any; env: Env; to: string[]; variants: Variant[]; factory?: TransportFactory; design?: Design; now?: Date }): Promise<ProbeResult> {
  const { db, env, to } = input;
  assertInMemoryDb(db);
  const now = input.now ?? new Date();
  const design = input.design ?? { ...defaultDesign(), preheader: "A short note from the store" };
  const notes: string[] = [];
  await seed(db, to, now);

  const sends: ProbeSend[] = [];
  const pending: Promise<void>[] = [];
  let label: Variant = input.variants[0];
  const factory = capturing(input.factory, (mail) => { const v = label; pending.push(rawOf(mail).then((raw) => { sends.push({ variant: v, to: String(mail.to), smtp: "accepted", subject: typeof mail.subject === "string" ? mail.subject : null, raw }); })); }, () => import("nodemailer"));

  for (const variant of input.variants) {
    label = variant;
    if (variant === "simple-test") {
      for (const addr of to) {
        const r: any = await adminSendSmtpTestEmail(ADMIN, addr, env, factory);
        if (!r.success) { sends.push({ variant, to: addr, smtp: "rejected", subject: null, raw: null }); notes.push(`${variant} → ${addr}: ${r.message}`); }
      }
    } else if (variant === "template-test") {
      for (const addr of to) {
        const r: any = await adminSendTemplateTestEmail(ADMIN, { recipient: addr, subject: "A short note from the store", design }, { db, env, factory } as never);
        if (!r.success) { sends.push({ variant, to: addr, smtp: "rejected", subject: null, raw: null }); notes.push(`${variant} → ${addr}: ${r.message}`); }
      }
    } else {
      const tag = variant === "campaign" ? "P16A-C" : "P16A-D";
      const saved: any = await adminSaveEmailTemplate(ADMIN, { name: `P16A ${variant} ${now.getTime()}`, category: "MARKETING", subject: `{{firstName}}, a short note from {{storeName}} [${tag}]`, status: "ready", design }, { db, env } as never);
      if (!saved.ok) { notes.push(`${variant}: the template could not be saved (${saved.message}).`); continue; }
      const created: any = await createEmailCampaign({ name: `P16A ${variant} ${now.getTime()}`, templateId: saved.template?.id ?? saved.id }, { db });
      if (!created.ok) { notes.push(`${variant}: the campaign could not be created (${created.message ?? created.code}).`); continue; }
      const id = created.campaign.id as string;
      const t0 = new Date(now.getTime() - 2 * 3_600_000);
      const prep: any = await prepareCampaignRecipients(id, {}, { db, now: t0 });
      if (!prep.ok) { notes.push(`${variant}: the audience could not be prepared (${prep.message ?? prep.code}).`); continue; }
      const sched: any = await transitionEmailCampaignStatus(id, "SCHEDULED", { db, now: t0, scheduledAt: new Date(now.getTime() - 3_600_000).toISOString() });
      if (!sched.ok) { notes.push(`${variant}: the campaign could not be scheduled (${sched.message ?? sched.code}).`); continue; }
      const d: any = await dispatchEmailCampaign(id, { db, now });
      if (!d.ok) { notes.push(`${variant}: dispatch failed (${d.message ?? d.code}).`); continue; }
      const workerEnv = variant === "campaign" ? env : { ...env, EMAIL_TRACK_OPENS: "false", EMAIL_TRACK_CLICKS: "false" };
      const w: any = await processEmailQueue({ db, env: workerEnv, factory, now });
      if (w.sent < to.length) notes.push(`${variant}: ${w.sent} of ${to.length} sent (failed ${w.failed}, skipped ${w.skipped}, deferred ${w.deferred}, retry ${w.retryScheduled}).`);
      await Promise.all(pending);
      for (const addr of to) if (!sends.some((s) => s.variant === variant && s.to === addr)) sends.push({ variant, to: addr, smtp: "rejected", subject: null, raw: null });
    }
  }
  await Promise.all(pending);
  return { sends, notes };
}
