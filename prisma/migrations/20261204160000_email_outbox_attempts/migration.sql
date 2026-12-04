-- email_outbox_attempts: an append-only history of what the email drain did with each outbox row (claimed, entered the sender,
-- accepted / rejected / unknown, suppressed or refused before dispatch). Additive, no backfill: rows sent before this migration have no history.

CREATE TABLE "email_outbox_attempts" (
    "id" TEXT NOT NULL,
    "emailOutboxId" TEXT NOT NULL,
    "claimToken" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "errorKind" TEXT,
    "providerMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_outbox_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "email_outbox_attempts_emailOutboxId_createdAt_idx" ON "email_outbox_attempts"("emailOutboxId", "createdAt");

ALTER TABLE "email_outbox_attempts" ADD CONSTRAINT "email_outbox_attempts_emailOutboxId_fkey" FOREIGN KEY ("emailOutboxId") REFERENCES "email_outbox"("id") ON DELETE CASCADE ON UPDATE CASCADE;
