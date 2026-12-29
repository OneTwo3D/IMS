### Return cases ask for and book what is left of the order (switched off) (sales)

Nothing differs while `return_cases_enabled` is off.

- A case refund that takes the last of an order comes to the order's total less every refund made before it: the same figure in the preview, on the case page, in the "Refund in WooCommerce" task, on the recorded payment and on the credit note. Four items at 24.99 paid 99.96 ask for 99.96, not 99.98.
- A case on an order a rounding penny below its parts can refund the parts, as the order page can.
- The check that refunds never pay back more than was paid uses the same rounding allowance as the order page, so a full refund of many lines is no longer refused over pennies.
