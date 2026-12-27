### Refunding a cancelled order saves nothing (accounting)

- A refund of a cancelled order was refused but partly saved: the refund, its lines and a credit note number stayed, and the accounting retry could later post a credit note for it. It is now refused before anything is written.
- A WooCommerce refund of a cancelled order is held once on Sync > Exceptions. Record it manually (posted invoice only, after confirming the invoice was not already credited) or mark it settled outside IMS. The two cannot both succeed, a named credit note must cover the refund, and the order's task counts what is already credited, each credit note once.
- A payment taken back on a cancelled order is reported once, to be credited by hand.
