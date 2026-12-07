### Parallel run: orphaned-allocation reversal and hand-made ASNs no longer misread a shadow

- When every Group A2 journal of an order was held as a shadow (the incumbent accounting system owns that debit, shown by the durable shadow record), the Allocated Inventory reversal raised for units that left the order (re-allocation, cancel, close, deferral unwind) no longer tells the operator to post it by hand. The refusal says the incumbent system owns the debit and its reversal; where the hold shadows the reversal it is recorded as a shadow (activity `allocation_reversal_shadowed`). IMS credits nothing and records no relief. A debit that is partly IMS's own journal keeps the original refusal.
- The nightly Allocated reversal retry skips an order whose reversal is already recorded as a shadow, so it is not re-shadowed every night or allowed to crowd out orders IMS owes.
- While ASN creation is held, ASNs are made by hand in the warehouse's system and IMS holds no map of them. The automatic align-down of a lower Mintsoft balance now holds (with a reason) instead of reading "no ASN known" as "nothing inbound", and a booked-in callback for an ASN IMS does not know is reported as unknown while creation is held, waits (re-read every six hours) and is not dead-lettered. With ASN creation live both behave as before.
- Nothing new is sent to Mintsoft or Xero.

Docs: docs/installation.md (readers of sync rows under a shadow: the three findings are closed).
