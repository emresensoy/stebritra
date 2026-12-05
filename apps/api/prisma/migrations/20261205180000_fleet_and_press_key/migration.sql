-- D-026: fleet membership in the service, one payment per press, reception per record.
ALTER TABLE "Device" ADD COLUMN "ttnGatewayId" TEXT;
CREATE UNIQUE INDEX "Device_ttnGatewayId_key" ON "Device"("ttnGatewayId");

ALTER TABLE "Invoice" ADD COLUMN "pressKey" TEXT;
CREATE UNIQUE INDEX "Invoice_pressKey_key" ON "Invoice"("pressKey");

ALTER TABLE "DataRecord" ADD COLUMN "reception" JSONB;
