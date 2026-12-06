### Mintsoft order amendment understands kits (warehouse sync)
- The line amendment no longer deletes a kit's components and re-adds the kit SKU. Mintsoft lists a kit as its components, so a kit line is now satisfied by its pinned recipe components at quantity x factor (or by the kit SKU itself), and only goods that are neither a wanted line nor a component of a wanted kit are deleted.
- The amendment is ordered adds, updates, deletes, and stops at the first failed request, so a refused or timed-out add can no longer leave a live order short of goods.

Docs: docs/mintsoft.md (Order Dispatch Push, line amendments of kit orders).
