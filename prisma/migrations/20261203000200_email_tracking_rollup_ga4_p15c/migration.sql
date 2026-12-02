-- P15 migration C: lifetime rollup of purged tracking events and the latest GA4 Data API snapshot per scope. Additive only: two new tables.
-- CreateTable
CREATE TABLE "EmailTrackingRollup" (
    "scopeKey" TEXT NOT NULL,
    "opensRaw" INTEGER NOT NULL DEFAULT 0,
    "opensFlagged" INTEGER NOT NULL DEFAULT 0,
    "opensUnique" INTEGER NOT NULL DEFAULT 0,
    "opensUniqueAny" INTEGER NOT NULL DEFAULT 0,
    "clicksRaw" INTEGER NOT NULL DEFAULT 0,
    "clicksFlagged" INTEGER NOT NULL DEFAULT 0,
    "clicksUnique" INTEGER NOT NULL DEFAULT 0,
    "clicksUniqueAny" INTEGER NOT NULL DEFAULT 0,
    "linkTotals" JSONB,
    "coveredUntil" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailTrackingRollup_pkey" PRIMARY KEY ("scopeKey")
);

-- CreateTable
CREATE TABLE "EmailGa4Snapshot" (
    "scopeKey" TEXT NOT NULL,
    "metrics" JSONB NOT NULL,
    "rangeFrom" TIMESTAMP(3) NOT NULL,
    "rangeTo" TIMESTAMP(3) NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailGa4Snapshot_pkey" PRIMARY KEY ("scopeKey")
);
