### Mintsoft order amendment no longer breaks kit orders (warehouse sync)
- On an order that holds a kit, the line amendment no longer deletes a kit's component rows and re-adds the kit SKU. IMS now writes nothing that belongs to a kit: the plain lines are amended as before, and any kit change (refunded, quantity changed, added after the create) is raised as a HIGH standing row on Sync > Exceptions asking for the kit to be adjusted in the warehouse by hand. Rows IMS cannot explain are left and reported.
- An adopted order's unmapped-items row now closes only when the amendment actually left nothing in place.
- Orders with no kit are amended exactly as before.

Docs: docs/mintsoft.md (Order Dispatch Push, line amendments of kit orders).
