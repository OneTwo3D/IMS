### Return cases: the remaining money and rest faults (switched off) (sales)

Nothing differs while `return_cases_enabled` is off. No migration.

- A second request for the rest of a payment that is still to be made keeps the case at "Refund to pay", and a person with the refund right can decide that it is not paid.
- After "only this was paid", a later shop refund of no more than what was short is asked about instead of being credited again; a person can record it as that rest, and nothing is booked.
- Goodwill, fees and agreed amounts stay within what the items were paid, never the shipping's money: goodwill nobody typed is lowered to fit, the others are refused.
- A refund that would pay back more than the customer paid, VAT included, is refused and the form says by how much. An earlier refund that cannot be priced counts at least at what is known of it.
- Claiming shipping is no longer refused because units of a used-up line are listed at their full price.
- The case list and page take the order discount off item amounts, so they show what the request comes to.
- The request form says when an item or goodwill comes to less because money was already paid back or claimed, and units whose money has gone back are no longer said to be waiting for goods.
- The "Refund in WooCommerce" task of a case refund asks for the same figure as the case page.
- Withdrawing a request on an order marked as shipped warns that its units are not reserved again.
- A case on a cancelled order says what to do instead of sending the person to a refund the order refuses too.
