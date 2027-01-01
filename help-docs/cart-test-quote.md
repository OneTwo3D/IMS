# Cart test quote

**Sales → Cart test quote** shows what the new cart engine would charge for a basket you type in. It is for checking the engine while it is being built.

The page is **off by default**. It exists only while the cart engine is switched on (an administrator setting, `cart_engine_enabled`), and only for people who may create sales orders (Admin and Manager). While it is off there is no menu link and the address answers "not found".

**Nothing is saved.** No sales order, no quote, no customer change and no log entry of the basket is made, and nothing is sent to the shop. With **Calcurates, with duty from Dutify**, the basket and the delivery address (no name or telephone number) are sent to Calcurates to be priced, and the goods, their value, the shipping price and the destination country and state are sent to Dutify for the duty. The day's count of requests to each is saved, and Dutify's answers are kept for a day.

## Making a test quote

1. Press **New test quote**.
2. Add products by SKU, name or barcode and set the quantities. **Enter** (and a barcode scanner) adds the product of that SKU or barcode, or the only one found, and otherwise does nothing.
3. Choose a customer (or leave **Guest**), the customer type, and the delivery address. Each choice, **Guest** included, replaces the address, company, VAT number and EORI with what is held for that choice, or empties them.
4. Choose the currency, and type any coupon or store-credit codes, one per line (at most 20, each of at most 100 characters). A space or comma is part of a code.
5. Choose where the shipping prices and duty come from, type the test values (below) and press **Calculate**.

A VAT number has no effect while the customer type is **Private**. No billing address is used.

The result says whether the quote is complete. Above it, one line says what was priced (destination, customer type, tax treatment, delivery terms and the time, which is the server's), and a note appears once the form no longer matches it. A discount or fee that could not be worked out reads **not known**. A complete quote shows the lines, shipping, fees, VAT by rate, store credit applied and the amount due. An incomplete quote says why and shows **no total**. **How it was worked out** lists the steps the engine took.

## Where the figures come from

| From the connected shop, read only | Typed by you: test values |
|---|---|
| Discount rules, coupons, customer roles, the shop's catalogue, store-credit balances | What the business identifier check answers, and shipping prices and the duty quote unless **Calcurates, with duty from Dutify** is chosen |

Products, their GBP prices, exchange rates, VAT rates and the free shipping setting are this system's own.

- **Shipping from Calcurates.** Choose **Calcurates, with duty from Dutify** under **Shipping prices from**. **Calculate** then asks Calcurates for the options of the basket and address and lists them; choose one in **Chosen shipping option** and calculate again. Each calculation is one request against a daily allowance. It needs a country and a postcode, a weight on every product, and the shop's helper plugin 1.7.0 or later. Where no Calcurates key is stored, the page says that Calcurates is not set up. A product without a weight is named. Where Calcurates gives no answer, a chosen option stays chosen until an answer says what is offered. A choice of a Calcurates option that a new quote no longer offers is cleared, and the page says so. An option priced before a change of currency, basket or address, or before a calculation that did not hear from Calcurates, reads **earlier price, not current**.
- **Virtual products.** A virtual product, such as a gift card, is not shipped. Where every product in the basket is virtual, no shipping option is offered and the result says that nothing has to be shipped. Virtual products take no part in import duty, in the EU customs fees or in the value compared with the EU and Norway thresholds, and they do not decide the VAT rate of the shipping. A basket of gift cards only is compared with no threshold and shows no delivery terms. A gift card (a virtual product in the zero tax category) is at 0% VAT to any destination. This needs the shop's helper plugin 1.7.0 or later. Where the shop does not say whether a product is virtual (its catalogue cannot be read, or its helper plugin is older than 1.7.0), the quote is incomplete: shipping is shown as not available.
- **Duty from Dutify.** With the same choice, duty that an order needs is asked from Dutify, and nothing about duty is typed. **Dutify bills each request.** An answer for the same consignment is used again for a day without a new request, and test quotes stop at a daily allowance (25 requests unless set otherwise). Where no Dutify API key is stored, the page says that Dutify is not set up; where Dutify gives no usable answer, the quote is incomplete and has no duty figure in its place. The line above the form says whether the stored duty settings or the test settings are used, or that the stored settings cannot be read.
- **Shipping typed here.** Each typed price is an option; choose one in **Chosen shipping option**. The choice stays with its row; when that row is removed, left without a price, or calculated without one, the list shows **None chosen**. Free shipping is offered beside them where the shop's settings give it; it can be chosen after the first calculation has listed it. A free shipping choice that a new quote no longer offers is cleared, and the page says so.
- **Duty typed here.** Leave all duty amounts empty to say there is no duty quote. An order that needs one is then incomplete; duty is never taken as zero. An empty duty amount beside a filled one counts as 0. **Union handling fee within the additional charges** says how much of the additional charges is that fee; left empty with additional charges above 0 it is not known, and with none it is 0. The duty settings used with typed values are test values too: delivered duty paid to Switzerland and the United States, by courier, handling included, exported from Great Britain, EU fees at their defaults. With Calcurates and Dutify the stored EU fee settings apply, as in the comparison with the shop's orders; where none are stored or they cannot be read, a quote to the EU that needs them is incomplete, and the line above the form says so.
- **Business identifier.** For a business shipped to the EU with a VAT number or EORI, choose whether the check answers valid, not valid (the default) or not at all.

## Sale items and discount rules

A product on sale that also has a discount rule is charged the lower of the two prices: the sale price stays unless the rule's price for the whole line is below it. The trace says where a sale price was kept. The live shop still does otherwise: there a rule that applies replaces the sale price, even where the result is dearer.

## If the shop does not answer

Where the shop is not connected, or a part of it does not answer, the quote is incomplete and names what did not answer. A product that is not linked to the shop has no shop categories or origins, so shipping cannot be quoted for it.

## For developers

`next.config.ts` switches off the terminal log of server actions (`logging.serverFunctions`), because `next dev` would otherwise print the typed codes and addresses. It is off for every server action of the system.
