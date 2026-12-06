### Mintsoft: amending a kit order adds the kit with its Mintsoft ProductId (or its components), then removes old rows (warehouse)
- Mintsoft explodes a kit into component rows on create, refuses a bare kit SKU on an existing order (HTTP 200, `Success: false`, "Invalid ProductId!", which was silently accepted), and accepts it when the request carries the kit's Mintsoft ProductId. The amendment deleted the old component rows and then added the bare kit SKU, leaving the order without the kit's goods. It now adds the kit with its linked ProductId; with no linked ProductId it adds the pinned recipe's components instead. A kit SKU is never sent without a ProductId.
- Writes go updates, adds, then deletes (by the row ids read before the adds). An add or update that fails, including a `Success: false` answer, stops the pass with no delete sent.
- A kit with no linked ProductId and an unreadable recipe (or a part-unit quantity) refuses the amendment before any write. Refund, reduction and mixed-scope handling are unchanged.

Docs: docs/mintsoft.md, help-docs/warehouse.md.
