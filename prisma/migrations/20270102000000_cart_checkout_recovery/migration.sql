-- expand-only
-- What the recovery of interrupted checkouts keeps: that staff dealt with a payment outside the IMS, and that they were told of the current flag.
ALTER TABLE "cart_checkouts" ADD COLUMN "settled_by_hand_at" TIMESTAMP(3),
ADD COLUMN "attention_told_at" TIMESTAMP(3);
