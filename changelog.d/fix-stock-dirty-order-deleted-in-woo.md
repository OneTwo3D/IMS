### A WooCommerce order deleted there no longer holds stock pushes for ever (Sync)
- When an order IMS released or deleted is hard-deleted in WooCommerce, IMS now asks WooCommerce for it by id and records a confirmed "no such order" answer on the stock-guard entry. A timeout, a 5xx or a 404 from a missing route is not treated as a deletion and behaves exactly as before.
- Such entries are listed on Sync > Exceptions as "WooCommerce orders that no longer exist", with an administrator-only action "Confirmed deleted in WooCommerce" (recent sign-in required, recorded in the activity log as `wc_stock_dirty_order_confirmed_deleted`). Confirming clears the entry so positive stock pushes resume. IMS never clears these entries by itself.
- Adds one nullable column (`wc_stock_dirty_orders.deleted_confirmed_at`); no data change.

Docs: help-docs/woocommerce.md (Stock Sync section) describes the new exception and action.
