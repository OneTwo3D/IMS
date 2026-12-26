# Shop API

## Purpose

The webshop's way into the IMS, under `/api/shop/v1/`: it creates and changes baskets and asks what one costs. The IMS does all the arithmetic (see `cart-engine.md`); the shop shows what it is answered and works out no price of its own. There is no checkout yet.

## The switch

While `cart_engine_enabled` is off, which it is by default, every route answers 404 `not_found`, with or without a credential.

## Credentials and headers

The shop has one service credential, made and revoked on the server (`cart-engine.md`, "Shop API: access", which also has the request limit and the body limit).

| Header | Sent with | Value |
| --- | --- | --- |
| `Authorization` | every request | `Bearer <service token>` |
| `X-Api-Version` | every request | `1` |
| `X-Cart-Token` | a guest's basket | the `guestToken` of the answer that created it |
| `X-Cart-Customer` | a customer's basket | the customer id: 1 to 200 visible ASCII characters |

A call on an existing basket carries **exactly one** of the two basket headers. Both, neither, an ill-formed value, the wrong owner and an id that does not exist all get the same 404. The owner comes from these headers alone: a body names a customer only when the basket is created.

The guest token is in the create answer and in no other. Only its hash is stored, so a lost token cannot be had again: make a new basket.

## Rules of every answer

- **All amounts are text** (`"37.69"`), as are tax rates (`"0.2"` is 20%). Read them as decimals, never as binary numbers.
- A basket stores **no price**. Each quote prices it anew.
- **A changed discount rule, product category or customer role is seen after at most 5 minutes.**
- A refusal is `{ "error": { "code", "message", "details"? } }`. Act on `code` and `details`, not on `message`. No refusal repeats a refused value. (An incomplete quote is not a refusal: its `shipping_option_unknown` detail names the chosen `optionId`.)
- **Versions.** Every basket has a `version`. A change sends the version it was read at; a stale one is 409 `conflict` with `details.currentVersion`, and nothing is written. So a change whose answer was lost can be sent again: read the basket to see whether it took effect.
- **Creating has no retry key.** A repeated `POST /carts` leaves one more empty basket, which expires by itself.
- **Expiry.** Each change sets `expiresAt` 30 days ahead for a guest and 90 for a customer. An expired or converted basket is still answered by `GET`, with `status` `EXPIRED` or `CONVERTED`; every other call on it is 404.

## The calls

| Call | Body | Answer |
| --- | --- | --- |
| `GET /meta` | none | 200 `{ apiVersion, currencies, holdMinutes }` |
| `POST /carts` | `{ currency, customerId?, channel? }` | 201 `{ cart, guestToken? }` |
| `GET /carts/:id` | none | 200 `{ cart }` |
| `PATCH /carts/:id` | `{ version, ...changes }` | 200 `{ cart }` |
| `PUT /carts/:id/lines` | `{ version, lines }` | 200 `{ cart }` |
| `POST /carts/:id/quote` | `{}` or none | 200 `{ cart, quote }` |

Every call below also sends `Authorization` and `X-Api-Version: 1`.

**What to know before the first basket.**

```
GET /api/shop/v1/meta
200 { "apiVersion": 1, "currencies": ["GBP", "EUR"], "holdMinutes": 15 }
```

**Create.** Without `customerId` the basket is a guest's and the answer holds its `guestToken`; a `customerId` of `null` or `""` is a fault, not a guest. `channel` records which shop or assistant the basket came from (a lower-case letter, then up to 31 letters, digits, `_` or `-`; `web` if left out) and never changes.

```
POST /api/shop/v1/carts
{ "currency": "GBP" }
201 { "cart": { "id": "cm...", "owner": "guest", "channel": "web", "currency": "GBP", "customerType": "private", "vatNumber": null,
      "eori": null, "contact": { "name": null, "email": null, "phone": null }, "shipTo": null, "billTo": null, "codes": [],
      "shippingOptionId": null, "lines": [], "status": "ACTIVE", "version": 1, "expiresAt": "2027-01-24T09:20:39.756Z" },
      "guestToken": "<64 hex characters>" }
```

**Read.**

```
GET /api/shop/v1/carts/cm...
X-Cart-Token: <guestToken>
200 { "cart": { ... } }
```

**Change.** A key that is left out stays as it is. `contact` and each address are replaced whole; `null` clears an address. `codes` are coupon, gift card and store credit codes. A `shippingOptionId` is one of the quote's `shippingOptions`.

```
PATCH /api/shop/v1/carts/cm...
X-Cart-Token: <guestToken>
{ "version": 1, "shipTo": { "country": "GB", "postcode": "CB1 1AA" }, "codes": ["SPRING"] }
200 { "cart": { ..., "version": 2 } }
```

**Replace the lines.** All lines, every time. A product named twice is one line with the quantities added. A line takes `productId` and `quantity` only: a price or any other key is refused (`lines.N`, `unknown_key`). Whether a product exists is answered by the quote.

```
PUT /api/shop/v1/carts/cm.../lines
X-Cart-Token: <guestToken>
{ "version": 2, "lines": [{ "productId": "cm...", "quantity": 3 }] }
200 { "cart": { ..., "version": 3 } }
```

**Quote.** It writes nothing: no new version, no new expiry. It can ask the shipping and duty providers.

```
POST /api/shop/v1/carts/cm.../quote
X-Cart-Token: <guestToken>
{}
200 { "cart": { ... },
      "quote": { "status": "complete", "engineVersion": 6, "currency": "GBP", "pricedAt": "2026-12-25T09:20:39.764Z", "fxRateToBase": "1",
        "lines": [{ "productId": "cm...", "sku": "PART-A", "description": "Part A", "quantity": 3, "unitPrice": "4.99", "priceSource": "base",
          "onSale": false, "regularUnitPrice": "4.99", "ruleDiscount": "0.00", "couponDiscount": "0.00", "net": "14.97", "rulePriceChange": "0.00",
          "taxRate": "0.2", "tax": "2.9940", "hsCodes": ["847790"], "countryOfOrigin": "GB", "weightKg": null }],
        "fees": [],
        "shipping": { "optionId": "A", "label": "Courier", "net": "3.95", "taxRate": "0.2", "tax": "0.7900" },
        "shippingOptions": [{ "id": "A", "label": "Courier", "net": "3.95", "dutiesIncluded": false, "source": "provider" }],
        "treatment": { "scheme": "domestic", "deliveryTerms": null, "destination": "GB", "vatRemoved": false, "thresholdCurrency": null,
          "intrinsicValue": null, "convertedValue": null },
        "rejectedCodes": [{ "index": 0, "reason": "not_found" }], "businessIdUnverified": false,
        "totals": { "goodsSubtotal": "14.97", "ruleDiscountTotal": "0.00", "couponDiscountTotal": "0.00", "goodsNet": "14.97", "shippingNet": "3.95",
          "feesNet": "0.00", "taxByRate": [{ "rate": "0.2", "tax": "3.78" }], "taxTotal": "3.78", "grandTotal": "22.70" },
        "credit": { "applied": [], "total": "0.00" }, "amountDue": "22.70" } }
```

`net` amounts are without VAT. `shipping` is `null` where nothing is shipped (only virtual goods). `businessIdUnverified` says that VAT was removed for a business identifier that has still to be checked by hand. Codes are named by their position in `cart.codes`, counted from 0, as lines are in `details`.

Each entry of `fees` is a charge beside the goods and the shipping, for example:

```
{ "kind": "duty_fee", "label": "Import Duty", "net": "4.20", "taxable": false, "taxRate": "0", "tax": "0.0000",
  "components": { "duty": "2.00", "tax": "2.20", "handling": "0.00" } }
```

Where a fee is not taxable, its `taxRate` is `"0"` and its `tax` is `"0.0000"`. `components` says what a duty fee is made of, and is `null` for the other kinds.

### Fee kinds

| `kind` | Meaning |
| --- | --- |
| `duty_flat` | The flat EU import duty. |
| `uhf` | The EU customs fee. |
| `duty_fee` | Import duty and taxes collected now. |

### Where a price comes from

| `priceSource` | Meaning |
| --- | --- |
| `base` | The price as held, in the base currency. |
| `converted` | The base price turned into the quote's currency. |

### Shipping option sources

| `source` | Meaning |
| --- | --- |
| `provider` | Priced by the shipping provider. |
| `free_shipping` | A free shipping option of the shop. |

### Tax schemes

| `treatment.scheme` | Meaning |
| --- | --- |
| `domestic` | A sale with the destination's VAT, inside the home country. |
| `eu_ioss` | To the EU, VAT collected under IOSS. |
| `eu_ddp` | To the EU, duty and VAT collected now. |
| `eu_business` | To a business in the EU, without VAT. |
| `voec` | To Norway, VAT collected under VOEC: no single item is above the limit. |
| `export` | Any other export. |

Where a threshold was compared, `treatment.thresholdCurrency` names its currency, `intrinsicValue` is the value of the goods that cross the border in the quote's currency, and `convertedValue` is the value compared with the threshold, in `thresholdCurrency`. For the EU that is the whole order. For Norway it is the value of the dearest single unit, so `convertedValue` is not `intrinsicValue` converted.

### Delivery terms

`treatment.deliveryTerms` is `null` where none apply.

| `deliveryTerms` | Meaning |
| --- | --- |
| `DDP` | Duty is paid now. |
| `DDU` | The recipient pays duty on arrival. |

## An incomplete quote

A quote that cannot be completed is still 200. It holds exactly `status` (`incomplete`), `engineVersion`, `currency`, `pricedAt`, `fxRateToBase`, `lines`, `shippingOptions`, `treatment` (or `null`), `rejectedCodes`, `businessIdUnverified`, `reasons` and `details`. It has **no** `totals`, `credit`, `amountDue`, `fees` or `shipping`. Never add a price up from the parts, and never offer checkout for it. A line's `taxRate` and `tax` are `null` where they are not known.

A provider that fails, or that is being left alone after failures (`provider_paused` in the IMS log), shows as `shipping_unavailable` or `duty_unavailable`: never as a total without that part. Choosing the free shipping option, where it is offered, needs no shipping provider.

### Incomplete reasons

| `reason` | What the caller can do |
| --- | --- |
| `no_lines` | Put lines in the basket. |
| `no_address` | Set `shipTo` with a valid country. |
| `product_unavailable` | Remove or correct the line that `details` names; the `why` says what is wrong with it. |
| `no_exchange_rate` | Quote in another currency (the base currency is first in `GET /meta`), or try later. |
| `unsupported_rule` | Nothing: a discount rule of the shop cannot be priced or read. Tell staff, and try later. |
| `unsupported_coupon` | Where the `why` is `not_readable`, try again later; if it stays, tell staff: a coupon has to be corrected in the shop, and until then the basket can be quoted without the code. Otherwise remove the code that `details` names from `codes`. |
| `shipping_unavailable` | Complete the address parts `details` lists, if any; otherwise try again after two minutes, or choose the free shipping option if offered. If it stays, tell staff. |
| `shipping_not_chosen` | Set `shippingOptionId` to the `id` of one of `shippingOptions`. |
| `shipping_option_unknown` | The chosen option is not offered for this basket now: choose one of `shippingOptions` again. |
| `tax_rate_missing` | Complete the address parts `details` lists, if any; otherwise tell staff: a VAT rate is not set up. |
| `duty_unavailable` | Try again after two minutes; if it stays, tell staff: duty cannot be worked out for this basket. |
| `balance_unavailable` | The balance of a store credit or gift card cannot be read: try later, or remove the code. |

`details` holds, by reason: `line` and `productId` with a `why` (`product_unavailable`, `no_exchange_rate`), `code` with a `why` (`unsupported_coupon`), `missing` (`no_address`, `shipping_unavailable`, `tax_rate_missing`), `optionId` (`shipping_option_unknown`). Not every reason has a detail.

### Why a line is refused

| `why` | Meaning |
| --- | --- |
| `quantity` | The quantity is not a whole number in range. |
| `unknown_product` | No product has that id. |
| `variable_parent` | The product has variants: send a variant. |
| `not_sellable` | The product is not sold. |
| `tax_inclusive_price` | Its price is held with VAT, which cannot be priced yet. |
| `no_price` | It has no price. |
| `zero_price` | Its price is 0 and the product is not marked as sold free of charge. Staff mark it on the product, or give it a price. |
| `no_exchange_rate` | No rate turns its price into the currency. |

### Why a code cannot be priced

| `why` | Meaning |
| --- | --- |
| `discount_type` | A kind of coupon that is not priced. |
| `item_limit` | It is limited to a number of items. |
| `per_user_limit` | It is limited per customer. |
| `other` | It has another limit that is not priced, or a value that is not understood. |
| `not_readable` | The shop's coupons could not be read: try again later. If it stays, a coupon has to be corrected in the shop; the basket can be quoted without the code. |
| `not gathered` | It was not read. |
| `usage limit reached` | It has been used up. |
| `unreadable date` | Its expiry date cannot be read. |
| `email restricted` | It is limited to certain e-mail addresses. |

### Missing address parts

| `missing` | Meaning |
| --- | --- |
| `country` | Set `shipTo.country`. |
| `state` | Set `shipTo.state`. |
| `postcode` | Set `shipTo.postcode`. |

### Rejected codes

`rejectedCodes` lists codes that were read and do not apply. They do not make a quote incomplete.

| `reason` | Meaning |
| --- | --- |
| `not_found` | No such code. |
| `expired` | It has expired. |
| `minimum_spend` | The basket is below its minimum. |
| `maximum_spend` | The basket is above its maximum. |
| `not_applicable` | Nothing in the basket qualifies. |
| `already_applied` | The same code is already applied. |
| `individual_use` | It, or another code, may not be combined. |

## What a basket accepts

A body with a key that is not listed is refused (`body`, `unknown_key`); an address, `contact` or line with one is refused likewise.

### Request bodies

| Body or object | Keys |
| --- | --- |
| `POST /carts` | `currency, customerId, channel` |
| `PATCH /carts/:id` | `version, currency, customerType, vatNumber, eori, contact, shipTo, billTo, codes, shippingOptionId` |
| `PUT /carts/:id/lines` | `version, lines` |
| `POST /carts/:id/quote` | none |
| `shipTo, billTo` | `country, state, postcode, city, line1, line2, company` |
| `contact` | `name, email, phone` |
| `each of lines` | `productId, quantity` |

`currency` is one of `GET /meta`. `customerType` is `private` or `business`. `country` is two upper-case letters. An e-mail address has the form `x@y.z`. Text is trimmed, empty is `null`, and control characters are refused.

### Limits

| What | Most |
| --- | --- |
| `lines` | 200 |
| `quantity` | 9999 |
| `codes` | 20 |
| `one code` | 64 |
| `customerId` | 200 |
| `productId` | 200 |
| `contact.name` | 200 |
| `contact.email` | 254 |
| `contact.phone` | 50 |
| `vatNumber, eori` | 40 |
| `each address part` | 200 |
| `shippingOptionId` | 200 |
| `channel` | 32 |
| `lines as sent` | 1000 |
| `codes as sent` | 200 |

`lines`, `quantity` (from 1, whole), `codes`, `lines as sent` and `codes as sent` count items; the others count characters. `lines` is counted after equal products are merged, `codes` after repeats without regard to case are dropped. A list longer than allowed as sent is refused as a whole.

## Errors

### Error codes

| `code` | Status | Meaning |
| --- | --- | --- |
| `invalid` | 400 | `details.faults` lists the faults as `{ field, why }`; nothing was written. A body with a key it does not take is answered with that alone (`body`, `unknown_key`), before any value is looked at; otherwise every fault is listed. |
| `unauthorized` | 401 | The service credential is missing, unknown or revoked. |
| `not_found` | 404 | No basket of the caller by that id, one that can no longer be changed or quoted, or the switch is off. |
| `conflict` | 409 | The version is stale: read the basket, build the change again from what you read, and send it with that basket's `version`. |
| `checkout_in_progress` | 409 | A change of a basket whose checkout is waiting for payment or paid; nothing was written. `details.status` is `PAYMENT_PENDING` or `PAID`. No call can start such a checkout yet. |
| `refused` | 422 | Kept for checkout; no call answers it yet. |
| `unsupported_version` | 426 | Send `X-Api-Version: 1`. |
| `rate_limited` | 429 | Wait the seconds of `Retry-After`. |
| `server_error` | 500 | A fault in the IMS. Try later. |
| `not_configured` | 503 | A quote cannot be made until staff store the setting `details.setting`. |

### Fault `field` paths

`N` is a position in the list as sent, counted from 0. `body` is the body as a whole.

| `field` |
| --- |
| `body` |
| `version` |
| `currency` |
| `customerId` |
| `channel` |
| `customerType` |
| `vatNumber` |
| `eori` |
| `shippingOptionId` |
| `contact` |
| `contact.name` |
| `contact.email` |
| `contact.phone` |
| `shipTo` |
| `shipTo.country` |
| `shipTo.state` |
| `shipTo.postcode` |
| `shipTo.city` |
| `shipTo.line1` |
| `shipTo.line2` |
| `shipTo.company` |
| `billTo` |
| `billTo.country` |
| `billTo.state` |
| `billTo.postcode` |
| `billTo.city` |
| `billTo.line1` |
| `billTo.line2` |
| `billTo.company` |
| `codes` |
| `codes.N` |
| `lines` |
| `lines.N` |
| `lines.N.productId` |
| `lines.N.quantity` |

### Fault `why` codes

| `why` | Meaning |
| --- | --- |
| `required` | Absent, null or empty where a value is needed. |
| `format` | The wrong type, a form that is not accepted, or a control character. |
| `not_whole` | A number with a fraction. |
| `out_of_range` | A number below or above its bounds. |
| `too_long` | Text, or the body, over its limit. |
| `too_many` | A list over its limit. |
| `unknown_key` | The object at `field` has a key that is not its own; the key is not repeated. |
| `unknown` | No customer of that id can own a basket. |
| `not_enabled` | The currency is not active. |
