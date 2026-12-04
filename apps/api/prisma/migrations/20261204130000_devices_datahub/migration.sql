-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('open', 'paid', 'expired');

-- CreateTable
CREATE TABLE "Device" (
    "id" UUID NOT NULL,
    "walletId" TEXT NOT NULL,
    "ttnDeviceId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "ownerUserId" UUID,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Invoice" (
    "id" UUID NOT NULL,
    "walletId" TEXT NOT NULL,
    "payTo" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'open',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "txHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRecord" (
    "id" UUID NOT NULL,
    "walletId" TEXT NOT NULL,
    "ttnDeviceId" TEXT NOT NULL,
    "counter" INTEGER NOT NULL,
    "lat" DOUBLE PRECISION,
    "lon" DOUBLE PRECISION,
    "fix" BOOLEAN NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "invoiceId" UUID NOT NULL,
    "txHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Device_walletId_key" ON "Device"("walletId");

-- CreateIndex
CREATE INDEX "Device_ownerUserId_idx" ON "Device"("ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_txHash_key" ON "Invoice"("txHash");

-- CreateIndex
CREATE INDEX "Invoice_walletId_createdAt_idx" ON "Invoice"("walletId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DataRecord_invoiceId_key" ON "DataRecord"("invoiceId");

-- CreateIndex
CREATE INDEX "DataRecord_walletId_createdAt_idx" ON "DataRecord"("walletId", "createdAt");

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Device"("walletId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRecord" ADD CONSTRAINT "DataRecord_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Device"("walletId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRecord" ADD CONSTRAINT "DataRecord_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
