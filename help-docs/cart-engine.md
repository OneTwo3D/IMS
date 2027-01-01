# Cart engine: webshop checkouts

This page is about the webshop's checkouts in IMS. The webshop is **switched off**, so none of what follows happens yet.

## Products with a price of 0

The webshop refuses a product whose price is 0 unless it is marked **Sold free of charge** on the product (see [Products](products.md)). In the comparison of the cart engine with past orders, an order that would pass but for such an unmarked product is listed as not compared for that reason, not as a failure. Where something else had changed since the order, the row still says so.

## Sold-out products

The webshop sells a sold-out product only where **Webshop pre-order** is ticked on the product (see [Products](products.md)). Without the tick a checkout that wants more than is free is refused as out of stock. **When out of stock** (oversell) on the product does not change this.

## Selling to other countries

A checkout takes baskets to the UK and abroad: EU private buyers (IOSS up to 150 EUR of goods, duty paid above), EU businesses, Norway (VOEC) and exports, duty paid or unpaid. A basket is stopped before anything is paid where the tax rate of the destination has no IOSS or VOEC set-up, or where the VAT account (IOSS or DDP), the EU fee account or the rounding account its invoice needs is not set, or the scheme's posting type cannot be confirmed with Xero; the activity log says which (see below). The other accounts, such as shipping, discount and the reverse-charge tax type, are checked only after payment: if one of them is missing, the paid checkout gets no order and is listed under **Webshop checkouts to check**. Without the shop IOSS number the order is still made, with a warning on the order.

The warehouse is sent the IOSS number of an IOSS order (where that setting of the Mintsoft integration is on) and a buyer's VAT number where the order has one. It is **not** sent the EORI number, whether a parcel goes duty paid or unpaid, or the duty amounts.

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
- IMS tried five times to take the money and has no answer, because the payment provider did not answer or was not available to be asked;
- a payment is still open a day after the checkout was started;
- the provider reports something that does not fit the checkout, such as another amount or reversed money.

Compare the checkout with the payment provider's own records before you act on it.

If the provider sends word that a payment of a paid checkout failed, but does not confirm it when IMS asks, nothing changes and you are not notified. The activity log gets one warning for that checkout: look the payment up on the provider's own page.

## Checkouts to check

**Sync > Exceptions** has a section **Webshop checkouts to check**. It lists the checkouts that a notification named, and every checkout that was paid an hour or more ago and still has no order. The section is there only when there is something in it. It shows no customer details: use the order number, or look the payment reference up at the payment provider. Each row says in words what happened.

You need the permission to process sales, and IMS may ask you to sign in again before an action. Which buttons a row has depends on the checkout:

- **Try again** makes the order, asks the payment provider how an open payment stands, or asks again for the money of an order. It never starts a new payment. Asking for the money takes the customer's payment. If it fails, the row stays, with the reason; a paid checkout that could not be made into an order can then also be recorded as **Payment dealt with**. Where an earlier request for the money got no answer, or could not be recorded, the row keeps saying that the money may have been taken, even if the provider refuses the next request: check at the payment provider.
- **Payment dealt with** is for a checkout without an order whose payment you have settled yourself, for example by refunding it at the payment provider. The checkout ends and IMS will not change it again. The customer can buy the same basket again. If the payment is still open, cancel it at the payment provider first: otherwise the customer can still pay.
- **Checked** is for a checkout that has an order, once you have looked at it and done what was needed. IMS will not ask for the money any more. A request that was already on its way can still take it: IMS then records it and lists the checkout again. If that request gets no answer, the checkout is listed again too, because nobody knows whether the money was taken. The order, its invoice and its payments stay as they are.

A paid checkout that was not yet listed is listed as soon as **Try again** fails to complete it. IMS then stops trying it by itself, also where it still had tries left: finish it here.

No button refunds money. Do that at the payment provider.

**Payment dealt with** and **Checked** ask for a reason. It is kept in the activity log, so do not write names, addresses, e-mail addresses or other personal details in it.

A checkout that the webshop does not start because a tax rate or a VAT account is not set up to match what the shopper would be charged has an entry in the activity log with the reason: at most one a day for the same problem with the same tax rates, however many baskets meet it. An amount in the entry is that of the first of those baskets. Nothing was paid; put the rate or account right.

A paid checkout whose VAT scheme no longer comes out as it was priced is listed here too, with no order: a tax rate or a VAT account has changed since. The activity log says which. Put the rate or account right, then press **Try again**; otherwise refund the payment at the payment provider and use **Payment dealt with**.

## EORI numbers to check

An EU business that gives an EORI number pays no VAT. When the EU's EORI service cannot be reached, the webshop accepts the number without checking it. The order made from such a checkout is listed under **Webshop checkouts to check**, with its order number and the EORI number, and it has an activity entry. The order page shows the number too. Check the number with the EU. If it is not valid, hold or cancel the order. Then press **EORI number checked** and confirm: this ends the reminder, your name and the time are recorded, and the row goes. The button changes nothing on the order. A VAT number is never accepted without a check.

## A payment without a checkout

If the payment provider reports a payment that no checkout holds, you are notified once, with the provider, its reference, the amount and the currency. IMS waits ten minutes first, because a report can arrive just before the checkout is saved. Look the payment up at the provider, and refund it there if there is no order for it.
