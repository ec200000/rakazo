-- A bot's own computer can run on its owner's PC through the desktop app.
ALTER TABLE "computers" ADD COLUMN "onUserDevice" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "computers" ADD COLUMN "userDeviceId" TEXT;
