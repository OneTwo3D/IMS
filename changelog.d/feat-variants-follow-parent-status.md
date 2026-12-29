### Variations follow their parent's lifecycle status

- While a variable product is Draft, EOL or Archived, its variations show and behave as that status. Their own status is kept and applies again when the parent is Active. The variation edit form shows and edits the own status, with a note while it is overridden.
- Applies to the product editor, deactivate and bulk deactivate, CSV import and bulk edit, the WooCommerce import and the automatic archive. CSV import and export carry a variation's own status, and the shop is sent the own status.
- The automatic archive no longer archives a variation on its own while its parent is not Active.
- A WooCommerce import no longer makes a product that is EOL or Archived in IMS Active again when it is published in the shop.
- Migration (expand-only): new column `products.ownLifecycleStatus`, filled from the current status. Shown statuses are not changed by the migration.
- Data saved before this change is corrected by `scripts/rederive-variation-statuses.ts` (dry run by default; not run by a deploy). A later shop import of a product also applies the rule to its variations.
