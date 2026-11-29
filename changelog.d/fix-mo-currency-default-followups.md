### Manufacturing: order currency default follows the real rate lookup (manufacturing)
- The create-order dialog defaults to the manufacturer's currency only when the real rate lookup can rate it (the FX source setting applies: under Aelia a currency that has only ECB rates is no longer defaulted). The currency list now carries a `usable` flag computed with the same resolver. If a defaulted currency's rate still comes back missing, the order goes back to the base currency.
- When the manufacturer has no usable currency and the currency had been set from an earlier manufacturer, it goes back to the base currency. Switching between manufacturers that share a currency updates the "Currency set from" name.
- The rate is requested together with the defaulted currency, and Create stays blocked until it has arrived, so it cannot submit the previous currency's rate.
- The last-manufacturer pre-fill no longer overrides a manufacturer the user has already picked.
- Reorder report: a rate lookup that throws is reported as its own skip reason ("fx lookup failed") with the error, logged at ERROR; if every product failed that way the run fails instead of reporting success. The skipped note now shows the reason detail.
- Help docs updated.
