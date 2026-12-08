### Daily-batch parallel-run guard follow-ups (xero)

- A batch IMS itself forced into a shadow (reason `incumbent_era_record`) now counts as incumbent-era evidence, so a later rebuild of its persisted reference is blocked instead of posting the incumbent's work or throwing.
- A batch whose posting key an operator marked handled (or holds a claim on) no longer aborts the nightly run from the recreate sweep: it is reported in the run's errors and the other batches carry on.
- GR/IR: marking a refused reclass handled means "left unsent", never "posted by hand". Its movements (and the rest of their orders) are consumed under the incumbent-shadow marker, not a `GRIR-` reference, so the order does not count as reclassed and no transit leg is written. The `daily_batch_grir_reclass_incumbent_era` kind is the one exception to "post by hand only if missing": never post it by hand.
- Run-start incumbent-shadow propagation only reads orders that still have unconsumed movements.
- Docs: `docs/installation.md` (switchover: the live-from instant must not be earlier than the incumbent's last daily-batch posting; incumbent-era undo wording).
