### Fixed

- A sales order to a country outside the UK and the EU (Jersey and Guernsey included) whose only matching rate was a 0% "No VAT" rate produced an invoice the accounting system refused. Goods lines now take the 0% zero-rated output (`ZERORATEDOUTPUT`) rate, and on an order created in IMS with no order VAT, whose goods are all on that rate, the shipping and discount are invoiced on it too. A country with a sales rate above 0% of its own is not affected. Existing manual export orders that already store the "No VAT" rate on a line keep it: pick the VAT rate again on the order.
- The addresses-and-notes edit no longer moves a manual draft to another destination country while the full edit, which chooses the VAT rates again, is available.
- A destination country IMS does not recognise is now warned about. A blank shipping country falls through to the billing country in the form preview as it does on save, and editing a line with no stored VAT rate shows the rate that saving will apply.
- Margin figures find the home VAT rate when the company country is stored as a name ("United Kingdom").
