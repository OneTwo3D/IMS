### Legacy chargeback holds get a stamped clock, and the nightly store-credit check matches evidence per outcome (accounting)

- The stall alert for a removal held ahead of a chargeback now says "held since at least <date>" when the hold time was never recorded (a hold made before holds were stamped, with no withdrawal report), instead of claiming it was held more than 72 hours ago. A new one-off, `scripts/backfill-chargeback-hold-stamps.ts` (dry run by default, `--apply` to write, idempotent), stamps those legacy holds at their removal's creation time, marked as backfilled, so a later stamped hold can no longer move or double their alert.
- The nightly lost store-credit allocation check no longer treats a record that an invoice fell back to the 813 line as proof that its allocation was handled while the allocation is still unconfirmed. An invoice with both a fallback and a failed allocation whose failure record could not be written is now raised.

Docs: help-docs/xero-sync.md; docs/ops/chargeback-hold-stamp-backfill.md
