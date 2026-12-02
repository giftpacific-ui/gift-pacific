-- P15 migration B: e-mail open/click tracking (tracked messages, links and raw events). Additive only: two enums, three tables, their indexes and foreign keys. Nothing existing is altered.
-- CreateEnum
CREATE TYPE "EmailTrackingEventType" AS ENUM ('OPEN', 'CLICK');

-- CreateEnum
CREATE TYPE "EmailEventOrigin" AS ENUM ('UNCLASSIFIED', 'LIKELY_PROXY', 'LIKELY_AUTOMATED');

-- CreateTable
CREATE TABLE "EmailTrackedMessage" (
    "subjectId" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "recipientId" TEXT,
    "recoveryEmailId" TEXT,
    "preparedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "EmailTrackedMessage_pkey" PRIMARY KEY ("subjectId"),
    -- Not modelled by Prisma: exactly one subject, and it is the subject id.
    CONSTRAINT "EmailTrackedMessage_subject_check" CHECK ((("recipientId" IS NOT NULL)::int + ("recoveryEmailId" IS NOT NULL)::int) = 1)
);

-- CreateTable
CREATE TABLE "EmailTrackedLink" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "campaignId" TEXT,
    "destinationHash" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailTrackedLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailTrackingEvent" (
    "id" TEXT NOT NULL,
    "type" "EmailTrackingEventType" NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "recipientId" TEXT,
    "recoveryEmailId" TEXT,
    "subjectId" TEXT NOT NULL,
    "linkId" TEXT,
    "origin" "EmailEventOrigin" NOT NULL DEFAULT 'UNCLASSIFIED',
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dedupeKey" TEXT NOT NULL,

    CONSTRAINT "EmailTrackingEvent_pkey" PRIMARY KEY ("id"),
    -- Not modelled by Prisma (it ignores CHECK constraints): exactly one subject, and a click always names its link.
    CONSTRAINT "EmailTrackingEvent_subject_check" CHECK ((("recipientId" IS NOT NULL)::int + ("recoveryEmailId" IS NOT NULL)::int) = 1),
    CONSTRAINT "EmailTrackingEvent_click_link_check" CHECK ("type" <> 'CLICK' OR "linkId" IS NOT NULL)
);

-- CreateIndex
CREATE UNIQUE INDEX "EmailTrackedMessage_recipientId_key" ON "EmailTrackedMessage"("recipientId");

-- CreateIndex
CREATE UNIQUE INDEX "EmailTrackedMessage_recoveryEmailId_key" ON "EmailTrackedMessage"("recoveryEmailId");

-- CreateIndex
CREATE INDEX "EmailTrackedMessage_purgedAt_preparedAt_idx" ON "EmailTrackedMessage"("purgedAt", "preparedAt");

-- CreateIndex
CREATE INDEX "EmailTrackedMessage_scopeKey_idx" ON "EmailTrackedMessage"("scopeKey");

-- CreateIndex
CREATE UNIQUE INDEX "EmailTrackedLink_scopeKey_destinationHash_key" ON "EmailTrackedLink"("scopeKey", "destinationHash");

-- CreateIndex
CREATE INDEX "EmailTrackedLink_campaignId_idx" ON "EmailTrackedLink"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "EmailTrackingEvent_dedupeKey_key" ON "EmailTrackingEvent"("dedupeKey");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_scopeKey_type_occurredAt_idx" ON "EmailTrackingEvent"("scopeKey", "type", "occurredAt");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_scopeKey_type_subjectId_idx" ON "EmailTrackingEvent"("scopeKey", "type", "subjectId");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_recipientId_occurredAt_idx" ON "EmailTrackingEvent"("recipientId", "occurredAt");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_recoveryEmailId_occurredAt_idx" ON "EmailTrackingEvent"("recoveryEmailId", "occurredAt");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_linkId_type_idx" ON "EmailTrackingEvent"("linkId", "type");

-- CreateIndex
CREATE INDEX "EmailTrackingEvent_occurredAt_idx" ON "EmailTrackingEvent"("occurredAt");

-- AddForeignKey
ALTER TABLE "EmailTrackedMessage" ADD CONSTRAINT "EmailTrackedMessage_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "EmailCampaignRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailTrackedMessage" ADD CONSTRAINT "EmailTrackedMessage_recoveryEmailId_fkey" FOREIGN KEY ("recoveryEmailId") REFERENCES "RecoveryEmail"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailTrackedLink" ADD CONSTRAINT "EmailTrackedLink_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "EmailCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailTrackingEvent" ADD CONSTRAINT "EmailTrackingEvent_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "EmailCampaignRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailTrackingEvent" ADD CONSTRAINT "EmailTrackingEvent_recoveryEmailId_fkey" FOREIGN KEY ("recoveryEmailId") REFERENCES "RecoveryEmail"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailTrackingEvent" ADD CONSTRAINT "EmailTrackingEvent_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "EmailTrackedLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
