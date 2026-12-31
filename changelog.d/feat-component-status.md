### New product status: Component

- A part that is never sold on its own. It cannot be sold or used as an exchange item; it can be bought, reordered, counted, moved and used in kits and assemblies, and its stock is pushed to the shop as for a Draft.
- A shop import never changes it. Setting it sets the shop product to draft (a variation under an Active parent: private); if the shop later shows it as published, IMS switches it off again and writes an activity log line. Back to Active publishes it only where IMS had switched it off.
- Included in the dashboard's low-stock and out-of-stock counts, not in active products. Never archived automatically.
- `scripts/list-component-suggestions.ts` lists likely Component products. Read only.
- Migration (expand-only): adds the `COMPONENT` value to the product status. An older version of the app fails when it reads a product with that status, so set such products back to Draft before rolling back.
