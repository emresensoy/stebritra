-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "entryHash" TEXT,
ADD COLUMN     "pendingRecord" JSONB;

-- CreateIndex
CREATE INDEX "Invoice_status_idx" ON "Invoice"("status");
