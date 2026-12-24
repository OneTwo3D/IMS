# Cart test quote

**Sales → Cart test quote** shows what the new cart engine would charge for a basket you type in. It is for checking the engine while it is being built.

The page is **off by default**. It exists only while the cart engine is switched on (an administrator setting, `cart_engine_enabled`), and only for people who may create sales orders (Admin and Manager). While it is off there is no menu link and the address answers "not found".

**Nothing is saved.** No sales order, no quote, no customer change and no log entry is made, and nothing is sent to the shop.

## Making a test quote

1. Press **New test quote**.
2. Add products by SKU, name or barcode and set the quantities.
3. Choose a customer (or leave **Guest**), the customer type, and the delivery address. Each choice, **Guest** included, replaces the address, company, VAT number and EORI with what is held for that choice, or empties them.
4. Choose the currency, and type any coupon or store-credit codes, one per line.
5. Type the test values (below) and press **Calculate**.

The result says whether the quote is complete. A complete quote shows the lines, shipping, fees, VAT by rate, store credit applied and the amount due. An incomplete quote says why and shows **no total**. **How it was worked out** lists the steps the engine took.

## Where the figures come from

| From the connected shop, read only | Typed by you: test values |
|---|---|
| Discount rules, coupons, customer roles, the shop's catalogue, store-credit balances | Shipping prices, the duty quote, what the business identifier check answers |

Products, their GBP prices, exchange rates, VAT rates and the free shipping setting are this system's own.

- **Shipping.** Each typed price is an option; choose one in **Chosen shipping option**. The choice stays with its row; when that row loses its price or is removed, the list shows **None chosen**. Free shipping is offered beside them where the shop's settings give it; it can be chosen after the first calculation has listed it.
- **Duty.** Leave all duty amounts empty to say there is no duty quote. An order that needs one is then incomplete; duty is never taken as zero. The duty settings are test values too: delivered duty paid to Switzerland and the United States, by courier, handling included, exported from Great Britain, EU fees at their defaults.
- **Business identifier.** For a business shipped to the EU with a VAT number or EORI, choose whether the check answers valid, not valid (the default) or not at all.

## If the shop does not answer

Where the shop is not connected, or a part of it does not answer, the quote is incomplete and names what did not answer. A product that is not linked to the shop has no shop categories, so shipping cannot be quoted for it.
