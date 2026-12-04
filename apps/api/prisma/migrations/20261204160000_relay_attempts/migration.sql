-- CreateTable
CREATE TABLE "RelayAttempt" (
    "id" UUID NOT NULL,
    "walletId" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "result" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "invoiceId" UUID,
    "counter" INTEGER,
    "txHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RelayAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RelayAttempt_walletId_createdAt_idx" ON "RelayAttempt"("walletId", "createdAt");

-- AddForeignKey
ALTER TABLE "RelayAttempt" ADD CONSTRAINT "RelayAttempt_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Device"("walletId") ON DELETE RESTRICT ON UPDATE CASCADE;
