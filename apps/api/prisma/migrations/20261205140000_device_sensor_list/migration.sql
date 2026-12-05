-- A device wallet pays for several TTN end devices (sensors): ttnDeviceId becomes a list.
ALTER TABLE "Device" ADD COLUMN "ttnDeviceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
UPDATE "Device" SET "ttnDeviceIds" = ARRAY["ttnDeviceId"];
ALTER TABLE "Device" ALTER COLUMN "ttnDeviceIds" DROP DEFAULT;
ALTER TABLE "Device" DROP COLUMN "ttnDeviceId";
