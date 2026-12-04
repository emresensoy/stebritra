-- D-021: the paused escrow marketplace is removed. Drops its tables and enums (testnet demo data only).

-- DropForeignKey
ALTER TABLE "ChainAction" DROP CONSTRAINT "ChainAction_orderId_fkey";

-- DropForeignKey
ALTER TABLE "Dispute" DROP CONSTRAINT "Dispute_arbiterId_fkey";

-- DropForeignKey
ALTER TABLE "Dispute" DROP CONSTRAINT "Dispute_openedById_fkey";

-- DropForeignKey
ALTER TABLE "Dispute" DROP CONSTRAINT "Dispute_orderId_fkey";

-- DropForeignKey
ALTER TABLE "Evidence" DROP CONSTRAINT "Evidence_authorId_fkey";

-- DropForeignKey
ALTER TABLE "Evidence" DROP CONSTRAINT "Evidence_disputeId_fkey";

-- DropForeignKey
ALTER TABLE "Evidence" DROP CONSTRAINT "Evidence_mediaId_fkey";

-- DropForeignKey
ALTER TABLE "Listing" DROP CONSTRAINT "Listing_sellerId_fkey";

-- DropForeignKey
ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listingId_fkey";

-- DropForeignKey
ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_mediaId_fkey";

-- DropForeignKey
ALTER TABLE "Media" DROP CONSTRAINT "Media_ownerId_fkey";

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_buyerId_fkey";

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_listingId_fkey";

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_sellerId_fkey";

-- DropForeignKey
ALTER TABLE "OrderEvent" DROP CONSTRAINT "OrderEvent_orderId_fkey";

-- DropForeignKey
ALTER TABLE "Payout" DROP CONSTRAINT "Payout_sellerId_fkey";

-- DropForeignKey
ALTER TABLE "Shipment" DROP CONSTRAINT "Shipment_orderId_fkey";

-- DropTable
DROP TABLE "ChainAction";

-- DropTable
DROP TABLE "Dispute";

-- DropTable
DROP TABLE "Evidence";

-- DropTable
DROP TABLE "Listing";

-- DropTable
DROP TABLE "ListingPhoto";

-- DropTable
DROP TABLE "Media";

-- DropTable
DROP TABLE "Order";

-- DropTable
DROP TABLE "OrderEvent";

-- DropTable
DROP TABLE "Payout";

-- DropTable
DROP TABLE "Shipment";

-- DropEnum
DROP TYPE "ChainActionKind";

-- DropEnum
DROP TYPE "ChainActionStatus";

-- DropEnum
DROP TYPE "DisputeStatus";

-- DropEnum
DROP TYPE "ListingStatus";

-- DropEnum
DROP TYPE "ListingVisibility";

-- DropEnum
DROP TYPE "MediaKind";

-- DropEnum
DROP TYPE "OrderState";

-- DropEnum
DROP TYPE "PayoutStatus";

