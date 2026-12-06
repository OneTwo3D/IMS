### Mintsoft order amendment understands kits (warehouse sync)
- The line amendment no longer deletes a kit's components and re-adds the kit SKU. Mintsoft lists a kit as its components, so a kit line is now satisfied by its pinned recipe components at quantity x factor (or by the kit SKU itself).
- On an order that carries a kit, a row is deleted only when it matches a plain IMS line (even one refunded to nothing) or a component of a refunded or reduced kit, and a shared SKU keeps the kit's demand; any other row IMS cannot explain is left and reported on Sync > Exceptions. Component rows are updated by quantity only, so a kit's price is never rewritten.
- The amendment is ordered adds, updates, deletes and stops at the first failed request; a delete that fails is reported as a pending removal. If the kit recipes cannot be read, header changes still go and the lines wait.

Docs: docs/mintsoft.md (Order Dispatch Push, line amendments of kit orders).
