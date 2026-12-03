### First-load CLI: a SKU-by-name decision listed twice is first-wins (first-load)
- A product name listed twice in the `sku-name-overrides` decisions (one file or several) now applies the first row's SKU and type to the source rows, as the read-time decisions and the report already did; before, the CLI applied the last row while the report registered the first.
- Tests guard the decision path of the CLI: order and stability of the non-decision inputs, the KIT/BOM type column, several files per decision list, the raw product states re-ingest, and the report lines of both lists.
