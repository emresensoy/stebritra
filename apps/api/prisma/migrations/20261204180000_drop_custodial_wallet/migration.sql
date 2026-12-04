-- The custodial per-user Stellar wallet is removed (owner decision, 2026-12-04; the owner panel is
-- non-custodial since D-023). Drops the wallet table, its enum and the key check table (testnet
-- demo data only).

-- DropForeignKey
ALTER TABLE "Wallet" DROP CONSTRAINT "Wallet_userId_fkey";

-- DropTable
DROP TABLE "Wallet";

-- DropTable
DROP TABLE "KekCheck";

-- DropEnum
DROP TYPE "WalletProvider";
