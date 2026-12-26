-- AlterTable
ALTER TABLE "Item" ADD COLUMN "prAuthor" TEXT;
ALTER TABLE "Item" ADD COLUMN "prTriggerLabelsJson" TEXT;
ALTER TABLE "Item" ADD COLUMN "prLabelCleanupStatus" TEXT;
ALTER TABLE "Item" ADD COLUMN "prReviewPostedHeadSha" TEXT;

-- CreateIndex
CREATE INDEX "Item_projectId_prNumber_idx" ON "Item"("projectId", "prNumber");
