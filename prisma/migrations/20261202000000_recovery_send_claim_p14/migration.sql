-- P14 final safety correction: cross-kind (P13 <-> P14) duplicate prevention that holds under concurrent workers.
--
-- Why a column is needed: the per-contact PostgreSQL advisory lock (taken in application code, no schema needed) serialises every "check, then write" for one
-- contact, but a lock cannot be held while the worker talks to the SMTP server. Between "the pre-SMTP gate passed" and "the row is marked SENT" the only thing
-- the OTHER kind's worker can see is a durable mark on the row. This nullable timestamp is that mark ("this reminder is being sent right now").
--
-- Additive and backward compatible: one nullable column, no default, no backfill, no index (lookups already use "RecoveryEmail_contactId_idx"), no constraint.
-- Code that does not know the column keeps working. Rollback:  ALTER TABLE "RecoveryEmail" DROP COLUMN "sendClaimedAt";
ALTER TABLE "RecoveryEmail" ADD COLUMN "sendClaimedAt" TIMESTAMP(3);
