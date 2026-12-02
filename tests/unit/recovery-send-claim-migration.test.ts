/**
 * Static checks of the P14 follow-up migration (RecoveryEmail.sendClaimedAt). NOT a substitute for running it on PostgreSQL (see tests/integration/recovery-claim.postgres.test.ts,
 * which only runs when TEST_DATABASE_URL is set): it proves the migration is the smallest possible, purely additive, and in step with the Prisma schema.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../../prisma/", import.meta.url);
const DIR = "20261202000000_recovery_send_claim_p14";
const raw = readFileSync(new URL(`migrations/${DIR}/migration.sql`, root), "utf8");
const sql = raw.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim();
const schema = readFileSync(new URL("schema.prisma", root), "utf8");

test("the migration is exactly one statement: one nullable column on RecoveryEmail, no default, no backfill, no constraint, nothing destructive", () => {
  assert.equal(sql, 'ALTER TABLE "RecoveryEmail" ADD COLUMN "sendClaimedAt" TIMESTAMP(3);');
  assert.doesNotMatch(sql, /\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT|RENAME|NOT NULL|DEFAULT|UNIQUE|CHECK)\b/i);
  assert.match(raw, /Rollback:.*DROP COLUMN "sendClaimedAt"/, "the rollback is documented in the file");
});

test("it sorts after every earlier migration, is followed only by the P15 migrations, and the lock file is untouched", () => {
  const dirs = readdirSync(new URL("migrations/", root)).filter((d) => /^\d{14}_/.test(d)).sort();
  assert.deepEqual(dirs.slice(dirs.indexOf(DIR) + 1), ["20261203000000_email_campaign_utm_slug_p15a", "20261203000100_email_tracking_p15b", "20261203000200_email_tracking_rollup_ga4_p15c"], "only the three P15 migrations come after the P14 claim migration");
  assert.ok(DIR > "20261201000000_email_marketing_architecture_p07");
  assert.match(readFileSync(new URL("migrations/migration_lock.toml", root), "utf8"), /provider = "postgresql"/);
});

test("the Prisma field matches the column: optional DateTime on RecoveryEmail", () => {
  const model = schema.match(/model RecoveryEmail \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(model, /\n\s+sendClaimedAt\s+DateTime\?\s*(\/\/.*)?\n/);
  assert.doesNotMatch(model, /sendClaimedAt[^\n]*@(default|unique)/, "no default and no unique on the claim");
});
