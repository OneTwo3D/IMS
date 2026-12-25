-- expand-only
-- AlterTable
ALTER TABLE "mobile_devices" ADD COLUMN     "push_token" TEXT;

-- CreateTable
CREATE TABLE "mobile_device_push_types" (
    "device_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "enabled_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mobile_device_push_types_pkey" PRIMARY KEY ("device_id","type")
);

-- CreateTable
CREATE TABLE "push_events" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "source_key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "path" TEXT,
    "po" TEXT,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "user_id" TEXT,
    "suppressed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_deliveries" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claim_token" TEXT,
    "claimed_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "push_events_created_at_idx" ON "push_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "push_events_type_source_key_key" ON "push_events"("type", "source_key");

-- CreateIndex
CREATE INDEX "push_deliveries_status_available_at_idx" ON "push_deliveries"("status", "available_at");

-- CreateIndex
CREATE INDEX "push_deliveries_device_id_idx" ON "push_deliveries"("device_id");

-- CreateIndex
CREATE UNIQUE INDEX "push_deliveries_event_id_device_id_key" ON "push_deliveries"("event_id", "device_id");

-- CreateIndex
CREATE UNIQUE INDEX "mobile_devices_push_token_key" ON "mobile_devices"("push_token");

-- AddForeignKey
ALTER TABLE "mobile_device_push_types" ADD CONSTRAINT "mobile_device_push_types_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "mobile_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_deliveries" ADD CONSTRAINT "push_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "push_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_deliveries" ADD CONSTRAINT "push_deliveries_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "mobile_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
