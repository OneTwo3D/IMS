### WooCommerce export orders: untaxed shipping posts on Zero Rated (0%)

- An order sent outside the UK and the EU whose shipping carried no tax could match two active 0% rates (for example "Taxes & Duties" on No VAT and "Zero Rated (0%)" on ZERORATEDOUTPUT), so the invoice was held. That shipping now posts on the active 0% rate with Xero type ZERORATEDOUTPUT. UK and EU orders, taxed shipping and shipping that names a single rate are unchanged.

Docs: help-docs/troubleshooting.md ("an export order is held because its shipping could not be given one 0% tax type").
