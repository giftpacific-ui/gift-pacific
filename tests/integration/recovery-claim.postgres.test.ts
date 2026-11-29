/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * REAL-DATABASE test of the P13 / P14 cross-kind send claim (RecoveryEmail.sendClaimedAt + the per-contact advisory lock). Runs only when TEST_DATABASE_URL points at a
 * disposable PostgreSQL database that has ALL migrations applied (`prisma migrate deploy`, including 20261202000000_recovery_send_claim_p14) and the `pg` driver is
 * installed (it is not an app dependency). Otherwise every test is SKIPPED, which is NOT the same as passing.
 *
 *   TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/giftpacific_test pnpm test
 *
 * What this proves that the in-memory double cannot: two REAL database sessions (two connections, as two workers have) racing for the same contact, with the
 * advisory lock, READ COMMITTED visibility of the other session's committed claim, and the migrated column. What it does NOT do: it does not call the TypeScript
 * services (the integration tests have no Prisma client). It runs the SAME SQL steps as `claimRecoverySend` (src/server/services/incomplete-checkout-guard.service.ts)
 * by hand: lock the contact -> is an other-kind row SENT inside the window (sentAt, falling back to queuedAt, createdAt) or QUEUED with a fresh claim? -> stamp the
 * claim. If that function's steps change, change them here too (a unit test in tests/services/incomplete-checkout-p14-cross-kind-safety.test.ts compares the key SQL
 * fragments of both and fails when they drift).
 *
 * CLOCK: the 5-minute claim is stamped and judged on the PostgreSQL clock only: `(clock_timestamp() AT TIME ZONE 'UTC')`, exactly as production does. No application
 * clock exists in this file. (Production reads the separate 72-hour "sent inside the window" check through Prisma with the application's `now`; here that check uses
 * the same database clock, which is equivalent for the purposes of this test: nothing in it is within hours of the boundary except the explicit window cases.)
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

const url = process.env.TEST_DATABASE_URL;
const skip = !url && "TEST_DATABASE_URL not set - real-database tests skipped";
const run = `rc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const UTC_NOW = `(now() AT TIME ZONE 'UTC')`; // fixture inserts only; claim() below uses clock_timestamp() like production
const STALE_MS = 5 * 60_000; // RECOVERY_SEND_CLAIM_STALE_MS (EMAIL_PROCESSING_STALE_MS)

const clients: any[] = [];
async function connect(timeZone = "UTC"): Promise<any> {
  const { Client } = await import("pg" as string);
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query(`SET TIME ZONE '${timeZone}'`);
  clients.push(c);
  return c;
}
let admin: any;
const q = async (text: string, params: unknown[] = []) => { admin ??= await connect(); return admin.query(text, params); };

after(async () => {
  if (admin) {
    for (const sql of [`DELETE FROM "RecoveryEmail" WHERE id LIKE $1`, `DELETE FROM "EmailContact" WHERE id LIKE $1`]) await admin.query(sql, [`${run}%`]).catch(() => {});
  }
  for (const c of clients) await c.end().catch(() => {});
});

const addContact = (n: string) => q(`INSERT INTO "EmailContact" (id, email, source, "updatedAt") VALUES ($1, $2, 'MANUAL', now())`, [`${run}_${n}`, `${run}_${n}@example.com`]);
/** A recovery row of `kind`; `sql` fragments are timestamp expressions (database clock), e.g. `${UTC_NOW} - interval '1 hour'`. */
const addRow = (n: string, contact: string, kind: "ABANDONED_CART" | "INCOMPLETE_CHECKOUT", status: "QUEUED" | "SENT", t: { queuedAt?: string; sentAt?: string; createdAt?: string; claimedAt?: string } = {}) =>
  q(
    `INSERT INTO "RecoveryEmail" (id, kind, "eventKey", step, "contactId", status, "queuedAt", "sentAt", "sendClaimedAt", "createdAt", "updatedAt")
     VALUES ($1, $2::"RecoveryEmailKind", $3, 1, $4, $5::"EmailDeliveryStatus", ${t.queuedAt ?? "NULL"}, ${t.sentAt ?? "NULL"}, ${t.claimedAt ?? "NULL"}, ${t.createdAt ?? UTC_NOW}, now())`,
    [`${run}_${n}`, kind, `${kind === "ABANDONED_CART" ? "ac" : "ic"}:${run}_${n}`, `${run}_${contact}`, status],
  );

/** The steps of claimRecoverySend, in one transaction on one session. Resolves to "claimed" or "refused". */
async function claim(c: any, rowId: string, contactId: string, otherKind: string, pauseAfterLockMs = 0): Promise<"claimed" | "refused" | "not_queued"> {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`recovery-contact:${contactId}`]);
    if (pauseAfterLockMs) await new Promise((r) => setTimeout(r, pauseAfterLockMs)); // widen the window in which an unlocked second session would slip through
    const blocking = await c.query(
      `SELECT r."id" FROM "RecoveryEmail" r
        WHERE r."contactId" = $1 AND r."kind" = $2::"RecoveryEmailKind"
          AND ( (r."status" = 'SENT'::"EmailDeliveryStatus" AND COALESCE(r."sentAt", r."queuedAt", r."createdAt") >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '72 hours')
             OR (r."status" = 'QUEUED'::"EmailDeliveryStatus" AND r."sendClaimedAt" >= (clock_timestamp() AT TIME ZONE 'UTC') - ($3::double precision * interval '1 millisecond')) )
        LIMIT 1`,
      [contactId, otherKind, STALE_MS],
    );
    if (blocking.rowCount > 0) { await c.query("COMMIT"); return "refused"; }
    const done = await c.query(
      `UPDATE "RecoveryEmail"
          SET "sendClaimedAt" = (clock_timestamp() AT TIME ZONE 'UTC'), "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE "id" = $1 AND "status" = 'QUEUED'::"EmailDeliveryStatus"`,
      [rowId],
    );
    await c.query("COMMIT");
    return done.rowCount === 1 ? "claimed" : "not_queued";
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

test("the migration added RecoveryEmail.sendClaimedAt: a nullable timestamp without default", { skip }, async () => {
  const { rows } = await q(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'RecoveryEmail' AND column_name = 'sendClaimedAt'`);
  assert.equal(rows.length, 1, "column exists (run `prisma migrate deploy`)");
  assert.equal(rows[0].data_type, "timestamp without time zone");
  assert.equal(rows[0].is_nullable, "YES");
  assert.equal(rows[0].column_default, null);
});

test("the per-contact advisory lock makes a second session wait until the first one has committed", { skip }, async () => {
  const [a, b] = await Promise.all([connect(), connect()]);
  await a.query("BEGIN");
  await a.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`recovery-contact:${run}_lock`]);
  await b.query("BEGIN");
  let bGotLock = false;
  const waiting = b.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`recovery-contact:${run}_lock`]).then(() => { bGotLock = true; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(bGotLock, false, "the second session waits while the first holds the lock");
  await a.query("COMMIT");
  await waiting;
  assert.equal(bGotLock, true);
  await b.query("COMMIT");
  // a DIFFERENT contact is not blocked by it
  await a.query("BEGIN"); await b.query("BEGIN");
  await a.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`recovery-contact:${run}_other1`]);
  await b.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`recovery-contact:${run}_other2`]);
  await a.query("COMMIT"); await b.query("COMMIT");
});

test("CONCURRENT: a P13 and a P14 row for the same contact, claimed by two real sessions at the same moment: exactly ONE wins (repeated 25 times)", { skip }, async () => {
  const [a, b] = await Promise.all([connect(), connect()]);
  for (let i = 0; i < 25; i += 1) {
    const n = `race${i}`;
    await addContact(n);
    await addRow(`${n}_p13`, n, "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW });
    await addRow(`${n}_p14`, n, "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
    const contactId = `${run}_${n}`;
    const [r13, r14] = await Promise.all([
      claim(a, `${run}_${n}_p13`, contactId, "INCOMPLETE_CHECKOUT", i % 2 ? 15 : 0),
      claim(b, `${run}_${n}_p14`, contactId, "ABANDONED_CART", i % 2 ? 0 : 15),
    ]);
    assert.deepEqual([r13, r14].sort(), ["claimed", "refused"], `trial ${i}: ${r13} / ${r14}`);
    const { rows } = await q(`SELECT count(*)::int AS n FROM "RecoveryEmail" WHERE "contactId" = $1 AND "sendClaimedAt" IS NOT NULL`, [contactId]);
    assert.equal(rows[0].n, 1, `trial ${i}: exactly one claim row`);
  }
});

test("without the lock the same race lets BOTH through (the control: proves the test can see the bug the lock prevents)", { skip }, async () => {
  const [a, b] = await Promise.all([connect(), connect()]);
  await addContact("nolock");
  await addRow("nolock_p13", "nolock", "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW });
  await addRow("nolock_p14", "nolock", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  const contactId = `${run}_nolock`;
  // Both sessions check first (nobody has claimed yet), then both write: what an unlocked implementation would do.
  const check = (c: any, other: string) => c.query(`SELECT 1 FROM "RecoveryEmail" WHERE "contactId" = $1 AND kind = $2::"RecoveryEmailKind" AND status = 'QUEUED' AND "sendClaimedAt" IS NOT NULL`, [contactId, other]);
  await a.query("BEGIN"); await b.query("BEGIN");
  const [ca, cb] = await Promise.all([check(a, "INCOMPLETE_CHECKOUT"), check(b, "ABANDONED_CART")]);
  assert.equal(ca.rowCount + cb.rowCount, 0, "both saw a free contact");
  await a.query(`UPDATE "RecoveryEmail" SET "sendClaimedAt" = ${UTC_NOW} WHERE id = $1`, [`${run}_nolock_p13`]);
  await b.query(`UPDATE "RecoveryEmail" SET "sendClaimedAt" = ${UTC_NOW} WHERE id = $1`, [`${run}_nolock_p14`]);
  await a.query("COMMIT"); await b.query("COMMIT");
  const { rows } = await q(`SELECT count(*)::int AS n FROM "RecoveryEmail" WHERE "contactId" = $1 AND "sendClaimedAt" IS NOT NULL`, [contactId]);
  assert.equal(rows[0].n, 2, "no lock = two claims = two e-mails");
});

test("the 72-hour window in SQL: queued long ago but SENT inside the window blocks; sent long ago (created recently) does not; a stale claim does not block", { skip }, async () => {
  const c = await connect();
  const H = (h: number) => `${UTC_NOW} - interval '${h} hours'`;
  // contact w1: the other kind was queued 80h ago but SENT 1h ago -> refused
  await addContact("w1"); await addRow("w1_old", "w1", "ABANDONED_CART", "SENT", { queuedAt: H(80), sentAt: H(1), createdAt: H(80) }); await addRow("w1_me", "w1", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  assert.equal(await claim(c, `${run}_w1_me`, `${run}_w1`, "ABANDONED_CART"), "refused");
  // contact w2: the other kind was SENT 80h ago although the row was created/queued 1h ago -> allowed
  await addContact("w2"); await addRow("w2_old", "w2", "ABANDONED_CART", "SENT", { queuedAt: H(1), sentAt: H(80), createdAt: H(1) }); await addRow("w2_me", "w2", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  assert.equal(await claim(c, `${run}_w2_me`, `${run}_w2`, "ABANDONED_CART"), "claimed");
  // contact w3: the other kind holds a claim older than the 5-minute stale window -> allowed; a fresh one -> refused
  await addContact("w3"); await addRow("w3_old", "w3", "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW, claimedAt: `${UTC_NOW} - interval '6 minutes'` }); await addRow("w3_me", "w3", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  assert.equal(await claim(c, `${run}_w3_me`, `${run}_w3`, "ABANDONED_CART"), "claimed");
  await addContact("w4"); await addRow("w4_old", "w4", "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW, claimedAt: `${UTC_NOW} - interval '1 minute'` }); await addRow("w4_me", "w4", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  assert.equal(await claim(c, `${run}_w4_me`, `${run}_w4`, "ABANDONED_CART"), "refused");
  // contact w5: a merely QUEUED other-kind row (no claim) never blocks a claim
  await addContact("w5"); await addRow("w5_old", "w5", "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW }); await addRow("w5_me", "w5", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  assert.equal(await claim(c, `${run}_w5_me`, `${run}_w5`, "ABANDONED_CART"), "claimed");
});

test("clock skew: the claim is stamped and judged on the database clock in UTC, whatever the session time zone of either worker", { skip }, async () => {
  const [a, b] = await Promise.all([connect("Asia/Dhaka"), connect("America/Los_Angeles")]);
  await addContact("tz");
  await addRow("tz_p13", "tz", "ABANDONED_CART", "QUEUED", { queuedAt: UTC_NOW });
  await addRow("tz_p14", "tz", "INCOMPLETE_CHECKOUT", "QUEUED", { queuedAt: UTC_NOW });
  const contactId = `${run}_tz`;
  assert.equal(await claim(a, `${run}_tz_p14`, contactId, "ABANDONED_CART"), "claimed");
  const { rows } = await q(`SELECT abs(extract(epoch FROM ((clock_timestamp() AT TIME ZONE 'UTC') - "sendClaimedAt"))) AS age FROM "RecoveryEmail" WHERE id = $1`, [`${run}_tz_p14`]);
  assert.ok(Number(rows[0].age) < 30, `the stored claim is the database's UTC time, not a local-time reading (age ${rows[0].age}s)`);
  assert.equal(await claim(b, `${run}_tz_p13`, contactId, "INCOMPLETE_CHECKOUT"), "refused", "an active claim blocks the other kind from a session in another time zone");
  await q(`UPDATE "RecoveryEmail" SET "sendClaimedAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '6 minutes' WHERE id = $1`, [`${run}_tz_p14`]);
  assert.equal(await claim(b, `${run}_tz_p13`, contactId, "INCOMPLETE_CHECKOUT"), "claimed", "a claim older than 5 minutes on the database clock no longer blocks");
});
