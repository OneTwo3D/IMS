### The EU VAT shadow report prints only a plain order identifier (fix)

- The `eu-vat:shadow` report (text and JSON) used to print the storefront's order number as it came. A custom order-number plugin can put free text in it, including a name or an e-mail address, and the report is the one the runbook calls safe to paste. The number is now printed only when it is a plain identifier (1 to 40 letters, digits or `. _ - / #`, starting with a letter or digit); anything else is replaced by the WooCommerce order id.

Docs: help-docs/xero-sync.md (shadow report, "What it prints") states the rule.
