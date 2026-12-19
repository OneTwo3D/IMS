### Refunded fees link to the order's fee line by id, not by name (fix)

- IMS now stores the WooCommerce fee item id on each fee line it imports (new nullable column `sales_order_lines.external_fee_item_id`, expand-only migration, no backfill). A storefront refund of a fee is linked through the refund line's `_refunded_item_id`, so two fees with the same name refunded separately each credit the right fee and a fee renamed in the storefront no longer quarantines the refund.
- An order imported before this change has no stored fee id and keeps the old name match (one fee with that name, otherwise the refund is held for an operator as before).

Docs: none beyond the refund-held message, which now says how the fee is matched; no operator step changes.
