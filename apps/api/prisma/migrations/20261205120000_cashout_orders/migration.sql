-- CreateTable
CREATE TABLE "CashoutOrder" (
    "id" UUID NOT NULL,
    "gaianOrderId" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "fiatAmount" TEXT NOT NULL,
    "fiatCurrency" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" INTEGER NOT NULL,
    "statusLabel" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashoutOrder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CashoutOrder_gaianOrderId_key" ON "CashoutOrder"("gaianOrderId");

-- CreateIndex
CREATE INDEX "CashoutOrder_owner_createdAt_idx" ON "CashoutOrder"("owner", "createdAt");
