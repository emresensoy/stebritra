-- CreateTable
CREATE TABLE "KekCheck" (
    "version" INTEGER NOT NULL,
    "checkHmac" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KekCheck_pkey" PRIMARY KEY ("version")
);
