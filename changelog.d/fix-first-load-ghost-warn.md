### First load: a ghost row that holds stock is a visible WARNING; the pack binds its SKU renames to the first load's list (first load, reconciliation pack)

- The first-load report now lists a dropped Qoblex ghost row that holds stock (a non-zero total, or a non-zero or unreadable warehouse cell) as a WARNING (`GHOST_ROW_DROPPED`, "STOCK DROPPED") with its SKU, its warehouse cells and its quantity, plus a `GHOST_ROW_DROPPED_STOCK_COUNT` WARNING per file. The row is still dropped (owner ruling: a warning, not a refusal), but the stock no longer vanishes behind an INFO line. A genuinely zero ghost stays INFO.
- The apply records the digest of its `sku-renames` input on the run record (`facts.skuRenamesSha256`). The pack's R14 compares it with the manifest's `skuRenames.sha256`: a different list is inconclusive (new reason SKU_RENAMES_NOT_FIRST_LOAD), the same list is listed, and a run without the recorded fact keeps the by-SKU check.
- A `skuRenames` list that could not be judged because a part failed to read now carries that part's own reason (for example QOBLEX_GHOST_STOCK) instead of a misleading SKU_RENAMES_REFUSED.
- The R14 "FROM spelling still in IMS" check compares SKUs case-insensitively.
- Tests: the unreadable-cell and blank-total ghost cases are no longer vacuous; the ghost test reads its columns by header name.

Docs: updated docs/installation.md (reason codes, binding paragraph, regenerated pack blocks) and docs/first-load-input-spec.md.
