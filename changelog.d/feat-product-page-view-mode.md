### Product page opens as a read-only summary (inventory)
- The product detail page now opens read-only: key fields, stock levels first, and the component list for kits and BOMs. **Edit** (or `?edit=1`) switches to the existing form; **Cancel** returns. Only roles with inventory edit permission see Edit.
- **Stock Levels** sits at the top of the right column; the stock adjustment form is collapsed behind an **Adjust stock** button (same form, same action). A Stock Flow button is on the Stock Levels card.
- Bill of Materials / Kit Components are clearly labelled as saved separately from **Save Product**, with an unsaved-changes warning and a confirm when cancelling edit mode or closing the tab.
- The sticky page header is opaque. UI only: no server action changed.

Docs: help-docs/inventory.md product detail page section updated.
