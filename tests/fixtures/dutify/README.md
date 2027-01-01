# Duty quote fixtures

Request bodies and answers of Dutify's landed cost endpoint, taken over from the shop's duty plugin, with the description text replaced. Every
request to Dutify is billed: none of these is fetched again by a test. The goods, products and line ids are reference values, not orders.

| File | What it shows |
|---|---|
| `eu-cif-es-origin` | GB to DE, goods of Spanish origin with freight: duty and import VAT on the EU basis, which includes the freight |
| `eu-tca-gb-origin` | GB to DE, goods of British origin: no duty, import VAT only, so the answer is not the all-zero one |
| `eu-uhf-de-two-lines` | GB to DE, two HS codes: the Union handling fee as an itemised additional charge, on which Dutify adds no VAT. Reconstructed from the figures of a quote, not a captured answer |
| `us-fob` | GB to the US: additional charges only, itemised in `included` |
| `us-fob-higher-freight` | The same consignment with dearer freight: no total but the landed cost changes, which is why the cache key leaves freight out for the US |

`*.request.json` is what was sent to get the answer of the same name.
