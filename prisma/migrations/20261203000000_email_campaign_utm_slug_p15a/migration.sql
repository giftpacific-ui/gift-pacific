-- P15 migration A: the stable utm_campaign identifier of an e-mail campaign. Additive: one nullable column and its unique index. No existing row is rewritten.
-- AlterTable
ALTER TABLE "EmailCampaign" ADD COLUMN "utmSlug" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "EmailCampaign_utmSlug_key" ON "EmailCampaign"("utmSlug");
