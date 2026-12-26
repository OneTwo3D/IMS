### Return cases: booking returned goods in, switched off (sales, warehouse, accounting)

- A new internal service books returned goods in on a return case: the units go into a chosen warehouse, or are recorded as scrapped, at the cost at which they left. A booking into stock posts DR Inventory / CR Cost of Goods Sold, dated the day of booking.
- The same service takes a booking back while its units are untouched, records units that will never arrive and records proof of sending. There is no page for it yet, and it does nothing while `return_cases_enabled` is off.
- A unit comes back once. Goods an older return route already brought back cannot be booked on a case. Once goods are booked on a case, a refund made in IMS cannot return the stock of those order lines, a shop refund is recorded without restocking them, and a returns-inbox restock of a product no return document expects is refused with the case number.
- One expand-only migration.
- The list of held accounting postings in the Xero help gains the two goods-in journals.

Docs: none — the service has no screen yet; operator help comes with the case page, and only the generated posting list changes now.
