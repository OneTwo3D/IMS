### Fixed

- A supplier's quote no longer writes over the buyer's notes on a purchase order. The shipping method, the supplier's notes, a note per line and the quoted quantities are kept in their own fields and shown on the purchase order ("Requested 10 → Quoted 8" where they differ). A quote without a delivery date or reference keeps what the order held. Notes already overwritten by earlier quotes are not restored.
- Supplier portal: the request for quotation shows the buyer's notes, requested delivery date and delivery address; purchase orders open to a detail page; quotations are listed under RFQs and no longer under Purchase Orders; the pages fit a phone screen; the quote form has clearer labels, a running total and currency symbols.
- Supplier portal: Help is a page written for suppliers (the internal manual is closed to them), and the portal names the buyer's company, the signed-in supplier and a contact address.
- Supplier portal: a supplier no longer sees the reference, delivery date or quoted quantity of another supplier's quote on an order that was moved to it; requests closed without being ordered are not listed as purchase orders; the help documents are returned only to a signed-in session.
- A supplier's quote that changes a quantity now updates the number of purchase units on the line with it, so the order page, the PDFs and the portal agree.
