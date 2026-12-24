### Fixed

- A sales order to a country outside the UK and the EU (Jersey and Guernsey included) whose only matching rate was a 0% "No VAT" rate produced an invoice the accounting system refused. Goods lines now take the 0% zero-rated output (`ZERORATEDOUTPUT`) rate, and on an order created in IMS with no order VAT the shipping and discount are invoiced on it too.
- A destination country IMS does not recognise is now warned about. A blank shipping country falls through to the billing country in the form preview as it does on save, and editing a line with no stored VAT rate shows the rate that saving will apply.
- Margin figures find the home VAT rate when the company country is stored as a name ("United Kingdom").
