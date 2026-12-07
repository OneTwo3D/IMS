### Purchasing: supplier product costs CSV import
- The Suppliers page has a new **Product costs CSV** menu (template, export, import) for supplier product costs (last unit cost, currency, optional supplier SKU and lead time). Suppliers and products are matched by name and SKU and are never created; the currency must be an active currency; a dry run reports refused rows; re-importing the same file changes nothing. The first-load input spec documents the file format.

Docs: help-docs/purchasing.md, docs/first-load-input-spec.md.
