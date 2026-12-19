### The EU VAT shadow report never prints the storefront order number (fix)

- The `eu-vat:shadow` report (text and JSON) used to print the storefront's order number as it came. A custom order-number plugin can put free text in it, including a name or an e-mail address, and the report is the one the runbook calls safe to paste. The report now prints the WooCommerce order id instead (the IMS order id when there is none); the free-text number is never printed.

Docs: help-docs/xero-sync.md (shadow report, "What it prints") states the rule.
- An `--orders` reference that matched no order is now listed only by its position (`reference 2 (not shown)`), never as typed, numeric or not.
