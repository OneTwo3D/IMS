-- expand-only
-- The paired user's sessionVersion at pairing time, so a password/role/deactivation change ends the scanner too.
ALTER TABLE "mobile_devices" ADD COLUMN "paired_session_version" INTEGER;
