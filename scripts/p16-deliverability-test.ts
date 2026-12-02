/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * OPERATOR SCRIPT (P16A): campaign-style deliverability test.
 *
 *   SEND  (needs real SMTP settings in .env, seed mailboxes YOU own):
 *     pnpm email:deliverability --to you@gmail.com[,other@yahoo.com] --i-own-these-mailboxes --confirm-send [--variants simple-test,template-test,campaign,campaign-no-tracking] [--design design.json]
 *   ANALYZE (no sending; paste "Show original" text of a received message into a file):
 *     pnpm email:deliverability --analyze received.txt --placement inbox|spam|promotions|updates|other
 *
 * It uses the real template/campaign/queue/SMTP services, but ONLY against an in-memory database (never the production database). It reports separately:
 * SMTP accepted, Gmail received, Inbox placement, Spam placement, SPF / DKIM / DMARC. It never claims Inbox placement from SMTP acceptance.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { freshDb } from "../tests/setup/helpers";
import { parseSmtpConfig } from "../src/lib/email/config";
import { assessMessage, buildStageReport, parseDeliverabilityArgs, VARIANTS, type Variant } from "../src/lib/email/deliverability";
import { runCampaignStyleProbe } from "./lib/campaign-style-probe";

const line = (s = "") => console.log(s);

function printAssessment(label: string, raw: string) {
  const { facts, findings } = assessMessage(raw);
  line(`  [${label}] From: ${facts.from ?? "?"} | structure: ${facts.structure.join(" > ")} | List-Unsubscribe: ${facts.hasListUnsubscribe ? "yes" : "no"} | click links: ${facts.trackedClickLinks} | pixels: ${facts.openPixels} | HTML ${facts.htmlBytes} B`);
  for (const f of findings.filter((x) => x.severity === "warn")) line(`      WARN ${f.id}: ${f.message}`);
}

async function analyze(file: string, placement: any) {
  const text = readFileSync(file, "utf8");
  const report = buildStageReport({ headersText: text, placement });
  line("Results (reported separately; none is derived from another):");
  line(`  SMTP accepted   : ${report.smtpAccepted.value} (${report.smtpAccepted.note})`);
  line(`  Gmail received  : ${report.gmailReceived.value} (${report.gmailReceived.note})`);
  line(`  Placement       : ${report.placement.value} (${report.placement.note})`);
  line(`  SPF             : ${report.auth.spf.verdict}  domain=${report.auth.spf.domain ?? "?"}  aligned with From=${report.auth.spf.aligned}`);
  line(`  DKIM            : ${report.auth.dkim.verdict}  d=${report.auth.dkim.domains.join(",") || "?"}  aligned with From=${report.auth.dkim.aligned}`);
  line(`  DMARC           : ${report.auth.dmarc.verdict}  ${report.auth.dmarc.policy ? `(${report.auth.dmarc.policy})` : ""}`);
  for (const n of [...report.auth.notes, ...report.notes]) line(`  note: ${n}`);
  // Findings only when the paste contains the message body too (a headers-only paste has no HTML/text parts to assess).
  if (/content-type:\s*(multipart\/|text\/html)/i.test(text)) { line(); line("Message findings:"); printAssessment("received", text); }
}

async function send(args: Extract<ReturnType<typeof parseDeliverabilityArgs>, { ok: true; mode: "send" }>) {
  const smtp = parseSmtpConfig(process.env);
  if (smtp.status !== "ready") { console.error("SMTP is not configured or invalid (see `pnpm smtp:verify`)."); process.exitCode = 1; return; }
  process.env.RATE_LIMIT_ENABLED = "false"; // the in-memory database has no shared counters; the seed list is capped at 3 addresses and 4 variants
  const design = args.designFile ? JSON.parse(readFileSync(args.designFile, "utf8")) : undefined;
  const db = freshDb();
  line(`Sending ${args.variants.length} variant(s) to ${args.to.length} seed mailbox(es) through ${smtp.config.host} as ${smtp.config.fromName} <${smtp.config.fromEmail}> ...`);
  const result = await runCampaignStyleProbe({ db, env: process.env, to: args.to, variants: args.variants, design });
  const dir = path.resolve(process.cwd(), `p16a-report-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { recursive: true });
  const rows: any[] = [];
  for (const s of result.sends) {
    const file = s.raw ? `${s.variant}__${s.to.replace(/[^a-z0-9.@-]/gi, "_")}.eml` : null;
    if (file && s.raw) writeFileSync(path.join(dir, file), s.raw);
    rows.push({ variant: s.variant, to: s.to, subject: s.subject, ...buildStageReport({ smtp: s.smtp, placement: "unknown" }), localCopy: file });
  }
  writeFileSync(path.join(dir, "report.json"), JSON.stringify({ generatedAt: new Date().toISOString(), sender: { name: smtp.config.fromName, email: smtp.config.fromEmail, smtpUser: smtp.config.user, host: smtp.config.host }, rows, notes: result.notes }, null, 2));
  line();
  for (const s of result.sends) line(`  ${s.variant.padEnd(22)} → ${s.to.padEnd(32)} SMTP ${s.smtp.toUpperCase()}`);
  for (const n of result.notes) line(`  note: ${n}`);
  line();
  line("What the sent messages contain (analysis of local structural copies):");
  for (const v of VARIANTS as readonly Variant[]) { const s = result.sends.find((x) => x.variant === v && x.raw); if (s?.raw) printAssessment(v, s.raw); }
  line();
  line("SMTP acceptance is ALL that was measured. Now, for each seed mailbox:");
  line("  1. Look in the mailbox and note where each variant landed (Inbox / Spam / Promotions / Updates). Subjects: campaign variants end with [P16A-C] / [P16A-D].");
  line("  2. Open each message → ⋮ → Show original → copy → save as a .txt file → run:  pnpm email:deliverability --analyze <file> --placement <where it landed>");
  line("  3. That prints SPF / DKIM / DMARC from Google's own verdicts. Compare the variants: the first one that leaves the Inbox shows which element matters.");
  line(`Local copies and report.json: ${dir}`);
  line("Notes: links/tokens in these probe messages are valid in shape but resolve only against this throw-away database (an unsubscribe link here unsubscribes nobody).");
  line("No sender can guarantee Inbox placement for every recipient.");
}

async function main() {
  const args = parseDeliverabilityArgs(process.argv.slice(2));
  if (!args.ok) { console.error(args.message); process.exitCode = 1; return; }
  if (args.mode === "analyze") return analyze(args.file, args.placement);
  return send(args);
}
void main();
