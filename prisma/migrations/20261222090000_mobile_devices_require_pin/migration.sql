-- expand-only
-- Per-scanner "Ask for a PIN" switch. Default on, so every paired scanner keeps today's behaviour.
ALTER TABLE "mobile_devices" ADD COLUMN "require_pin" BOOLEAN NOT NULL DEFAULT true;
