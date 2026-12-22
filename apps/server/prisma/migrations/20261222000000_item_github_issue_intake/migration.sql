-- AlterTable
ALTER TABLE "Item" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'cli';
ALTER TABLE "Item" ADD COLUMN "issueNumber" INTEGER;
ALTER TABLE "Item" ADD COLUMN "issueUrl" TEXT;
ALTER TABLE "Item" ADD COLUMN "issueAuthor" TEXT;
ALTER TABLE "Item" ADD COLUMN "issueTriggerLabelsJson" TEXT;
ALTER TABLE "Item" ADD COLUMN "issueLabelCleanupStatus" TEXT;

-- CreateIndex
CREATE INDEX "Item_projectId_issueNumber_idx" ON "Item"("projectId", "issueNumber");
