-- AlterEnum
ALTER TYPE "InvoiceStatus" ADD VALUE 'pending';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "txExpiresAt" TIMESTAMP(3);
