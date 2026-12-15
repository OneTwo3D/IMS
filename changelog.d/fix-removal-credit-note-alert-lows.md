### Removal credit note and alert follow-ups (accounting)
- The *Payment reversal detected* alert now splits a WooCommerce refund against the WHOLE recorded removal. When one removal was withdrawn ahead of a chargeback and a later one is still waiting, the split used to count only the withdrawn part and overstated what was left for the rest of the payment. The alert also says that, if a removal report follows, its figures are authoritative.
- The stalled-chargeback alert now also covers removals that never had a credit note (the hold is stamped on the order, and the 72 hours are counted from the latest hold, not from an older unrelated report). Its wording no longer claims a note was withdrawn when none existed. The alert is raised before its marker is written, so a failed alert is repeated, and orders already reported no longer hold the sweep's slots.
- The repeat of a failed hand-credit warning for a never-credited remainder no longer depends on the credit-note setting still being on.
- Tests: the wiring of the voided-invoice flag from the poller to the alert, the stall clock for a never-noted hold, and the sweep with the setting off.
- Docs: help-docs/xero-sync.md.
