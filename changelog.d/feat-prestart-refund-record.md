### A record for each shop refund IMS cannot book (WooCommerce)

- Behind the same switch, `wc_prestart_refund_tasks_enabled` (off by default). While off, nothing changes. Adds three empty tables.
- Each shop refund task now has a record of what the shop stated (dates, amount and currency, SKUs, names, quantities, matching product, gift card and kit flags), opened from the task on a read-only page. Nothing is booked. No customer details are stored.
- Closing a task stores the outcome and the person on the record. A task with a gift card reminds you to check that the card was cancelled.
- A task for an order that should be in IMS closes itself once the order is there with the refund recorded on it.
- A task that could not be written for a refund on a historical order is written by the daily check, and a slow shop request in that check is now aborted in time with the progress kept.
