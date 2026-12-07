### Mintsoft kit amendments: a refused kit change keeps its Exceptions row age; a linked kit that is not a bundle is refused (warehouse)
- The "order change not applied" row raised when a kit amendment is refused before any write is no longer closed and re-opened on every sweep: it stays open while the same refusal repeats, so its age grows and it escalates. It closes when the amendment is applied, fails some other way, or is no longer due.
- A kit linked to a Mintsoft product that Mintsoft answers 404 or empty for (not a bundle) is now refused before any write ("Mintsoft product <id> linked to kit <sku> is not a bundle in Mintsoft: set it up as a bundle in Mintsoft, or link the kit to its Mintsoft bundle.") instead of applying IMS's pinned recipe, which could rewrite the warehouse's rows. The pinned recipe is used only for a kit with no linked product.

Docs: docs/mintsoft.md, help-docs/warehouse.md.
