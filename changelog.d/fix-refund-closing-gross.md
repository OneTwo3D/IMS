### The last refund of an order takes what is left of its total (sales)

- An order stores each line's net and VAT rounded separately, so refunds worked out line by line could add up to a few pennies more or less than the order (four single refunds of 25.00 on an order of 99.96). The refund that takes the last of the order now shows, in the refund dialog and in the server's own figure, the VAT-inclusive total less the earlier refunds, where the difference is rounding only. Shop orders, exchanges, return cases and EU one-stop-shop refunds keep the figure of their own lines. The credit note posted to the accounting system is unchanged.
- A full refund is no longer refused where an imported order's total is a penny less than its parts.
- Shipping refunded in several steps no longer gains a further rounding allowance each time the VAT rate it posts under changes.
