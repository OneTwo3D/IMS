### Store credit counts in what can be refunded (sales)

No migration.

- An order paid partly with store credit can be credited for its whole value, the money paid plus the store credit. Before, the credit was left out of the limit. It is fully refunded only when all of it is credited.
- Refunds go back as money first, up to the money paid, then as store credit. The refund dialog, the Refund in WooCommerce task and the return case state the two apart.
- A WooCommerce refund is matched to the money share of a refund. A larger one is not linked by itself.
- A payment recorded against a refund of such an order is refused when the money paid back would be more than was paid in money.
- A WooCommerce refund that would pay back more money than was paid for such an order is parked for a person, who can record it manually. Recording by hand a refund that was parked for another reason shows these figures first.
- "The rest follows" states what the second request asks for, in money and store credit.
- Store credit that the import has not assessed keeps the lower limit, and a refused refund says why.
- The shipping charge and the amount still left that the order page offers include counted store credit. An order marked fully refunded at the old lower limit shows what is left, and it can be refunded.
