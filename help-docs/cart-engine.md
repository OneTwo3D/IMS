# Cart engine: webshop checkouts

This page is about the webshop's checkouts in IMS. The webshop is **switched off**, so none of what follows happens yet.

## Interrupted checkouts

A customer can close the browser after paying, or a message from the payment provider can get lost. The job **Checkout recovery** (**Settings > System > Scheduler**, group *Cart engine*, every 5 minutes, off until it is switched on) finishes such checkouts:

- it asks the payment provider again about a payment that is still open;
- it makes the sales order of a paid checkout;
- it takes the money of an order where that has not happened yet;
- it ends a checkout that was never paid once its time has passed, and frees the stock it held.

The job does nothing while the cart engine is switched off.

## When you are notified

Each active administrator gets a notification, once, when a checkout needs a check by a person. It names the checkout and nothing about the customer. The job stops trying that checkout. This happens, for example, when:

- an order could not be made after five tries;
- the payment provider did not answer a request to take the money, after five tries;
- a payment is still open a day after the checkout was started;
- the provider reports something that does not fit the checkout, such as another amount or reversed money.

Compare the checkout with the payment provider's own records before you act on it.

## A payment without a checkout

If the payment provider reports a payment that no checkout holds, you are notified once, with the provider, its reference, the amount and the currency. IMS waits ten minutes first, because a report can arrive just before the checkout is saved. Look the payment up at the provider, and refund it there if there is no order for it.
