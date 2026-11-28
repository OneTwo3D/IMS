### Reconciliation pack: ghost rows judged by their warehouse cells, renames checked against IMS (reconciliation pack, first load)

- A Qoblex ghost row (typed Unknown beside a typed row of the same SKU) is zero only when its all-warehouses total AND every warehouse quantity cell are blank or exactly zero. A total of 0 over cells that cancel (+5 in one warehouse, -5 in another) is stock the export shows: the stock part is inconclusive (QOBLEX_GHOST_STOCK) instead of the row being dropped as zero. The first-load ingest carries the warehouse cells in the `GHOST_ROW_DROPPED` note.
- R14 lists `FROM|qoblex-sku-rename-from-in-ims|TO` for an applied SKU rename whose source spelling IMS still holds (the first load's run record keeps no digest of its sku-renames input, so this is the binding the pack can check).
- A `skuRenames` list is refused (SKU_RENAMES_REFUSED) when its header is not the canonical one, or when a part the manifest names failed to read (it could not be judged against it).
- The dead ghost-quantity sum in the R2 evidence is gone; the stale "native map skips nothing" sentence in the pack docs is corrected. Tests added for the incoming-part renames, the R14 duplicate-identity guard and the evidence line cap.

Docs: updated docs/installation.md (regenerated pack blocks) and docs/first-load-input-spec.md.
