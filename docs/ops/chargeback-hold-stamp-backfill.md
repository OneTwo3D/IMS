# Backfill: stamp legacy removal holds ahead of a chargeback

**Why.** A removal held ahead of a full reversal's chargeback is stamped (activity `payment_removal_held_for_chargeback`) when it is held, and that stamp starts the 72-hour stall alert clock. A hold made before the stamp existed has none. Its clock then falls back to when the waiting removal was recorded, which can alert early, and a later stamped hold on the same order moves the clock. This one-off stamps those holds once.

**Who/where.** An administrator, once per database that has such holds (stage first; production had none while unused). Never from a shared session against a database you are not meant to change.

```bash
# 1. Read-only (the default): lists the orders that would be stamped.
tsx scripts/backfill-chargeback-hold-stamps.ts --dry-run
# 2. Write, after reading the list.
tsx scripts/backfill-chargeback-hold-stamps.ts --apply          # production also needs --allow-production
```

- Each stamp is dated at the earliest held removal's creation time (the best evidence; it is never later than the real hold) and its text says it was backfilled. The stall alert for such an order then reads "held since no earlier than <date>" (the real hold began on or after that date, so the wait may be shorter than 72 hours).
- Retention: hold stamps, and the resolution records the clock compares them with (reopened, released, covered by reversal, without chargeback), are exempt from the activity-log retention sweep, so a backfilled stamp is not purged and an old stamp cannot restart the clock of a later hold.
- Idempotent: an order is re-read under its lock and stamped only while its clock still rests on the fallback. A second `--apply` reports 0 stamped.
- Check afterwards: re-run `--dry-run`; it lists nothing. Stamps are rows in `activity_logs` with action `payment_removal_held_for_chargeback` whose description starts "A removal of order" and ends "Backfilled: ...".
- Limit: an order that already got a later stamped hold on top of a legacy one cannot be told apart from a modern hold, so it is not touched; its clock stays at the later stamp.
