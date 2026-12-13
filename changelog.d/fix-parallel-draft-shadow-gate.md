### Parallel-phase draft invoices: erased-contact gate and retirement fixes (accounting)
- An erased or anonymised order's draft invoice no longer records the customer's name or e-mail in its shadow record: the real-invoice payload goes through the same erasure gate as the sync row, so the shadow count matches the switch-off one and the fallback shadow row never carries the contact.
- A draft claimed while the draft switch cannot be read is handed back and retried instead of being cancelled as "switched off". A draft retired at the claim after an earlier attempt now says a stray Xero draft may exist.
- The switch-off sweep now fences on the attempt state it read (a row attempted in between is no longer marked "never sent") and also retires drafts left PROCESSING by a dead worker, with the stray-draft wording.
- Tests: the sweep and claim-boundary tests now drive real behaviour (where-honouring doubles, the claim path, an erased order, sibling document ownership).
