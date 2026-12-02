/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * REAL-DATABASE test of the P15 tracking schema and its SQL. Runs only when TEST_DATABASE_URL points at a disposable PostgreSQL database that has ALL migrations applied
 * (`prisma migrate deploy`, including 20261203000000..200) and the `pg` driver is installed. Otherwise every test is SKIPPED, which is NOT passing.
 *
 *   TEST_DATABASE_URL=postgresql://user:pass@host/db?sslmode=require pnpm test
 *
 * What it proves that the in-memory double cannot: the migrations produce the tables, indexes, CHECK constraints and foreign keys the application relies on, and the
 * statements below (the SAME SQL as src/server/services/email-tracking.service.ts) behave as designed on the DATABASE clock: the message stamp, the event insert
 * (one-minute idempotency, also under concurrent requests; the 3-second automated label; the 399d23h expiry guard) and the whole-message purge claim. It does not call the
 * TypeScript services (no Prisma client here); a unit test compares the key SQL fragments of both files and fails when they drift.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

const url = process.env.TEST_DATABASE_URL;
const skip = !url && "TEST_DATABASE_URL not set - real-database tests skipped";
const run = `tk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const clients: any[] = [];
async function connect(): Promise<any> {
  const { Client } = await import("pg" as string);
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query("SET TIME ZONE 'UTC'");
  clients.push(c);
  return c;
}
let admin: any;
const q = async (text: string, params: unknown[] = []) => { admin ??= await connect(); return admin.query(text, params); };

after(async () => {
  if (admin) {
    const like = `${run}%`;
    for (const sql of [
      `DELETE FROM "EmailTrackingEvent" WHERE "subjectId" LIKE $1 OR id LIKE $1`, `DELETE FROM "EmailTrackedMessage" WHERE "subjectId" LIKE $1`, `DELETE FROM "EmailCampaignRecipient" WHERE id LIKE $1`,
      `DELETE FROM "EmailCampaign" WHERE id LIKE $1`, `DELETE FROM "EmailContact" WHERE id LIKE $1`,
    ]) await admin.query(sql, [like]).catch(() => {});
  }
  for (const c of clients) await c.end().catch(() => {});
});

const scope = `c:${run}_camp`;
const SUBJECT = `${run}_rcp`;
async function seed() {
  await q(`INSERT INTO "EmailContact" (id, email, source, "updatedAt") VALUES ($1, $2, 'MANUAL', now()) ON CONFLICT (id) DO NOTHING`, [`${run}_ct`, `${run}_ct@example.com`]);
  await q(`INSERT INTO "EmailCampaign" (id, name, subject, "textBody", "updatedAt") VALUES ($1, 'Tracking test', 's', 't', now()) ON CONFLICT (id) DO NOTHING`, [`${run}_camp`]);
  await q(`INSERT INTO "EmailCampaignRecipient" (id, "campaignId", "contactId", "updatedAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`, [SUBJECT, `${run}_camp`, `${run}_ct`]);
}

/** The same statements as email-tracking.service.ts. */
const STAMP = `INSERT INTO "EmailTrackedMessage" ("subjectId", "scopeKey", "recipientId", "recoveryEmailId", "preparedAt")
          VALUES ($1::text, $2::text, $3::text, $4::text, (clock_timestamp() AT TIME ZONE 'UTC'))
          ON CONFLICT ("subjectId") DO NOTHING`;
const SENT = `UPDATE "EmailTrackedMessage" SET "sentAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "sentAt" IS NULL
        AND ("recipientId" IN (SELECT r."id" FROM "EmailCampaignRecipient" r WHERE r."emailJobId" = $1::text)
          OR "recoveryEmailId" IN (SELECT r."id" FROM "RecoveryEmail" r WHERE r."emailJobId" = $1::text))`;
/** $1 id, $2 type, $3 link id, $4 key prefix, $5 origin from the user agent, $6 subject id. */
const EVENT = `INSERT INTO "EmailTrackingEvent" ("id", "type", "scopeKey", "recipientId", "recoveryEmailId", "subjectId", "linkId", "origin", "occurredAt", "dedupeKey")
      SELECT $1::text, $2::"EmailTrackingEventType", m."scopeKey", m."recipientId", m."recoveryEmailId", m."subjectId", $3::text,
             (CASE WHEN p."o" = 'UNCLASSIFIED' AND (clock_timestamp() AT TIME ZONE 'UTC') - COALESCE(m."sentAt", m."preparedAt") < interval '3 seconds' THEN 'LIKELY_AUTOMATED' ELSE p."o" END)::"EmailEventOrigin",
             (clock_timestamp() AT TIME ZONE 'UTC'), $4::text || ':' || (floor(extract(epoch FROM clock_timestamp()) / 60))::bigint::text
      FROM "EmailTrackedMessage" m CROSS JOIN (SELECT $5::text AS "o") p
      WHERE m."subjectId" = $6::text AND (clock_timestamp() AT TIME ZONE 'UTC') < m."preparedAt" + interval '399 days 23 hours'
      ON CONFLICT ("dedupeKey") DO NOTHING`;
const PURGE = `UPDATE "EmailTrackedMessage" SET "purgedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE "purgedAt" IS NULL AND "subjectId" IN (
          SELECT m."subjectId" FROM "EmailTrackedMessage" m
          WHERE m."purgedAt" IS NULL AND m."preparedAt" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '400 days'
          ORDER BY m."preparedAt" ASC LIMIT $1)
        RETURNING "subjectId", "scopeKey", "preparedAt"`;
const stamp = (c = admin) => c.query(STAMP, [SUBJECT, scope, SUBJECT, null]);
const event = (c: any, i: string, key: string, origin = "UNCLASSIFIED", type = "OPEN", link: string | null = null) => c.query(EVENT, [`${run}_${i}`, type, link, key, origin, SUBJECT]);
const resetMessage = async () => { await q(`DELETE FROM "EmailTrackingEvent" WHERE "subjectId" = $1`, [SUBJECT]); await q(`DELETE FROM "EmailTrackedMessage" WHERE "subjectId" = $1`, [SUBJECT]); };

test("migrations: the tracking tables, indexes and constraints exist", { skip }, async () => {
  const idx = (await q(`SELECT indexname FROM pg_indexes WHERE tablename IN ('EmailTrackingEvent','EmailTrackedLink','EmailTrackedMessage','EmailCampaign')`)).rows.map((r: any) => r.indexname);
  for (const name of ["EmailTrackingEvent_dedupeKey_key", "EmailTrackingEvent_scopeKey_type_occurredAt_idx", "EmailTrackingEvent_scopeKey_type_subjectId_idx", "EmailTrackingEvent_recipientId_occurredAt_idx",
    "EmailTrackingEvent_recoveryEmailId_occurredAt_idx", "EmailTrackingEvent_linkId_type_idx", "EmailTrackingEvent_occurredAt_idx", "EmailTrackedLink_scopeKey_destinationHash_key", "EmailCampaign_utmSlug_key",
    "EmailTrackedMessage_recipientId_key", "EmailTrackedMessage_recoveryEmailId_key", "EmailTrackedMessage_purgedAt_preparedAt_idx", "EmailTrackedMessage_scopeKey_idx"]) assert.ok(idx.includes(name), name);
  const checks = (await q(`SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('"EmailTrackingEvent"'::regclass, '"EmailTrackedMessage"'::regclass)`)).rows.map((r: any) => r.conname);
  for (const c of ["EmailTrackingEvent_subject_check", "EmailTrackingEvent_click_link_check", "EmailTrackedMessage_subject_check"]) assert.ok(checks.includes(c), c);
  assert.equal((await q(`SELECT tablename FROM pg_tables WHERE tablename IN ('EmailTrackingRollup','EmailGa4Snapshot')`)).rows.length, 2);
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'EmailTrackingRollup'`)).rows.map((r: any) => r.column_name);
  for (const c of ["opensUnique", "opensUniqueAny", "clicksUnique", "clicksUniqueAny", "linkTotals", "coveredUntil"]) assert.ok(cols.includes(c), c);
});

test("CHECK constraints: a message and an event need exactly one subject, and a click needs a link", { skip }, async () => {
  await seed();
  await assert.rejects(q(`INSERT INTO "EmailTrackedMessage" ("subjectId", "scopeKey") VALUES ($1, $2)`, [`${run}_x1`, scope]), /check/i, "message without a subject");
  await assert.rejects(q(`INSERT INTO "EmailTrackedMessage" ("subjectId", "scopeKey", "recipientId", "recoveryEmailId") VALUES ($1, $2, $3, $3)`, [`${run}_x2`, scope, SUBJECT]), /check|foreign key/i, "message with two subjects");
  const bad = (sql: string, params: unknown[]) => q(`INSERT INTO "EmailTrackingEvent" ("id","type","scopeKey","recipientId","recoveryEmailId","subjectId","linkId","origin","dedupeKey") VALUES ${sql}`, params);
  await assert.rejects(bad(`($1,'OPEN',$2,NULL,NULL,$3,NULL,'UNCLASSIFIED',$1)`, [`${run}_b1`, scope, SUBJECT]), /check/i, "event without a subject");
  await assert.rejects(bad(`($1,'CLICK',$2,$3,NULL,$3,NULL,'UNCLASSIFIED',$1)`, [`${run}_b2`, scope, SUBJECT]), /check|foreign key/i, "a click without a link");
});

test("the insert is idempotent per minute on the database clock, also under 20 concurrent requests, and cascades with the recipient", { skip }, async () => {
  await seed(); await resetMessage(); await stamp();
  await q(`UPDATE "EmailTrackedMessage" SET "preparedAt" = "preparedAt" - interval '1 hour' WHERE "subjectId" = $1`, [SUBJECT]);
  const conns = await Promise.all(Array.from({ length: 20 }, () => connect()));
  const before = Date.now();
  const results = await Promise.all(conns.map((c, i) => event(c, `e${i}`, `OPEN:${SUBJECT}:-`)));
  const inserted = results.reduce((n, r) => n + r.rowCount, 0);
  const crossedMinute = Math.floor(before / 60_000) !== Math.floor(Date.now() / 60_000);
  assert.ok(inserted === 1 || (crossedMinute && inserted === 2), `one stored event per minute (inserted ${inserted})`);
  const row = (await q(`SELECT origin, abs(extract(epoch FROM ((clock_timestamp() AT TIME ZONE 'UTC') - "occurredAt"))) AS age FROM "EmailTrackingEvent" WHERE "subjectId" = $1 LIMIT 1`, [SUBJECT])).rows[0];
  assert.ok(Number(row.age) < 60, "occurredAt is the database's UTC time"); assert.equal(row.origin, "UNCLASSIFIED");
  await q(`DELETE FROM "EmailCampaignRecipient" WHERE id = $1`, [SUBJECT]);
  assert.equal((await q(`SELECT 1 FROM "EmailTrackingEvent" WHERE "subjectId" = $1`, [SUBJECT])).rowCount, 0, "deleting the recipient removes its events (ON DELETE CASCADE)");
  assert.equal((await q(`SELECT 1 FROM "EmailTrackedMessage" WHERE "subjectId" = $1`, [SUBJECT])).rowCount, 0, "...and its tracked message");
});

test("the 3-second automated label uses only database timestamps: right after the stamp it is LIKELY_AUTOMATED, ten seconds later UNCLASSIFIED; a flagged user agent stays flagged", { skip }, async () => {
  await seed(); await resetMessage(); await stamp();
  await event(admin, "fast", `OPEN:${SUBJECT}:fast`);
  assert.equal((await q(`SELECT origin FROM "EmailTrackingEvent" WHERE id = $1`, [`${run}_fast`])).rows[0].origin, "LIKELY_AUTOMATED", "within 3 seconds of the preparation stamp (sentAt not set yet)");
  await q(`UPDATE "EmailTrackedMessage" SET "preparedAt" = "preparedAt" - interval '1 hour', "sentAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '10 seconds' WHERE "subjectId" = $1`, [SUBJECT]);
  await event(admin, "slow", `OPEN:${SUBJECT}:slow`);
  assert.equal((await q(`SELECT origin FROM "EmailTrackingEvent" WHERE id = $1`, [`${run}_slow`])).rows[0].origin, "UNCLASSIFIED", "ten seconds after sending");
  await q(`UPDATE "EmailTrackedMessage" SET "sentAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE "subjectId" = $1`, [SUBJECT]);
  await event(admin, "scanner", `OPEN:${SUBJECT}:scanner`, "LIKELY_PROXY");
  assert.equal((await q(`SELECT origin FROM "EmailTrackingEvent" WHERE id = $1`, [`${run}_scanner`])).rows[0].origin, "LIKELY_PROXY", "a proxy label is never overwritten");
  const sentFirst = await q(SENT, [`${run}_nojob`]); assert.equal(sentFirst.rowCount, 0);
});

test("expiry guard and purge claim: events stop at 399 days 23 hours, the whole-message purge claims only messages older than 400 days, once", { skip }, async () => {
  await seed(); await resetMessage(); await stamp();
  await q(`UPDATE "EmailTrackedMessage" SET "preparedAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '399 days 22 hours' WHERE "subjectId" = $1`, [SUBJECT]);
  assert.equal((await event(admin, "old1", `OPEN:${SUBJECT}:o1`)).rowCount, 1, "still accepted at 399d 22h");
  await q(`UPDATE "EmailTrackedMessage" SET "preparedAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '399 days 23 hours 5 minutes' WHERE "subjectId" = $1`, [SUBJECT]);
  assert.equal((await event(admin, "old2", `OPEN:${SUBJECT}:o2`)).rowCount, 0, "refused after 399d 23h");
  assert.equal((await q(PURGE, [1000])).rows.filter((r: any) => r.subjectId === SUBJECT).length, 0, "not purgeable before 400 days");
  await q(`UPDATE "EmailTrackedMessage" SET "preparedAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '400 days 1 hour' WHERE "subjectId" = $1`, [SUBJECT]);
  const first = await q(PURGE, [1000]); assert.equal(first.rows.filter((r: any) => r.subjectId === SUBJECT).length, 1, "claimed");
  const second = await q(PURGE, [1000]); assert.equal(second.rows.filter((r: any) => r.subjectId === SUBJECT).length, 0, "claimed only once: a second purge cannot count it again");
  assert.ok((await q(`SELECT "purgedAt" FROM "EmailTrackedMessage" WHERE "subjectId" = $1`, [SUBJECT])).rows[0].purgedAt, "purgedAt is set");
});

test("EmailCampaign.utmSlug is unique", { skip }, async () => {
  await seed();
  await q(`UPDATE "EmailCampaign" SET "utmSlug" = $2 WHERE id = $1`, [`${run}_camp`, `${run}-slug`]);
  await q(`INSERT INTO "EmailCampaign" (id, name, subject, "textBody", "updatedAt") VALUES ($1, 'Other', 's', 't', now())`, [`${run}_camp2`]);
  await assert.rejects(q(`UPDATE "EmailCampaign" SET "utmSlug" = $2 WHERE id = $1`, [`${run}_camp2`, `${run}-slug`]), /unique|duplicate/i);
});
