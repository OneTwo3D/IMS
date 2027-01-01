### Refunds of shop orders sent before IMS started are listed as tasks (WooCommerce)

- New switch `wc_prestart_refund_tasks_enabled`, off by default. While off, nothing changes.
- With it on, a shop refund of an order IMS does not hold (sent before the opening stock was counted) raises one task under Sync > Exceptions, showing the order number, refund date, SKUs, quantities and amount. A person closes it as goods booked in by hand, nothing came back, or already corrected. A closed task is not raised again.
- The same task warns when a refund is recorded on an order held only as history, because IMS counts its units as never sent and brings no stock back.
- No stock, cost, invoice, credit note or ledger effect, and nothing is written to the shop.
