### WMS amend pass: held amendments no longer starve the batch (warehouse sync)

- An amendment held back for a kit that is not a bundle in the warehouse yet stays due until the bundle exists. It used to sit at the head of the 25-link amend batch and cost warehouse reads on every sweep, so 25 or more such orders starved every other amendment. Now such a link queues behind every amendment that is not held (least recently attempted first) and is not re-selected for 30 minutes after its last attempt unless the order changed since or its warehouse scope was marked dirty. Amendments that are not held behave exactly as before. Fewer warehouse reads, no new writes.
- Docs: none — internal batch ordering and retry spacing of an existing sweep; no screen, setting or operator step changes.
