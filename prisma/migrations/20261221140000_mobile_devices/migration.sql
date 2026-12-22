-- expand-only
-- Paired handheld scanners (token stored as a SHA-256 hash) and the optional scanner PIN hash on users.
ALTER TABLE "users" ADD COLUMN "mobile_pin_hash" TEXT;

CREATE TABLE "mobile_devices" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "last_seen_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "operator_user_id" TEXT,
    "operator_session_version" INTEGER,
    "operator_seen_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mobile_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mobile_devices_token_hash_key" ON "mobile_devices"("token_hash");
CREATE INDEX "mobile_devices_user_id_idx" ON "mobile_devices"("user_id");
CREATE INDEX "mobile_devices_operator_user_id_idx" ON "mobile_devices"("operator_user_id");

ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_operator_user_id_fkey" FOREIGN KEY ("operator_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
