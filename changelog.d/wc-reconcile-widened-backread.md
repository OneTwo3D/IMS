### WooCommerce: a reconcile back-reads newly selected order statuses before handing its position to the poll (sync)
- After a status is added to "Import order statuses", the order reconciliation now reads just that status from the poll's position (read-only), a page ceiling at a time across runs if the window is large, and then hands its position to the poll with the widened selection. Before, every clean reconcile skipped the hand-over, so in webhook-primary mode the poll position stayed old and the first poll after webhooks stopped could hit the page ceiling and stall. Behaviour is unchanged while the selection has not changed.

Docs: help-docs/woocommerce.md (order poll and reconcile paging) describes the back-read, its progress and its warnings.
