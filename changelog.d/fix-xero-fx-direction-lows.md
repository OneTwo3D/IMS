### Xero CurrencyRate: stricter direction census, near-miss fixtures, exact six places on large rates (xero)
- The census that keeps a reciprocal out of the Xero `CurrencyRate` now checks each write (file and expression, in lib/, app/ and scripts/), and refuses any `Decimal(1).div(`, `1 / x` or `.pow(-1)` in the files of the Xero connector and the two domain files that read or stamp the rate. A reciprocal whose divisor is not spelled like a rate used to pass.
- Rate-differs test fixtures now sit 0.01 either side of the IMS rate (1.26 / 1.24 against 1.25) instead of near the reciprocal.
- A rate above about 9 billion is rounded to six places without float noise, and the 10^12 limit is checked on the rounded value. No real rate is near this; ordinary rates round exactly as before.
- Help: the first live foreign Xero document is to be hand-checked in its journal (base value = total / rate), because no automated check can read the ledger side.
