### Manufacturing: order currency default follow-ups (manufacturing)
- The currency list computes the "can this currency be rated" verdict only when asked (the new-manufacturing-order dialog); the other pages that list currencies no longer pay for it.
- When a currency defaulted from the manufacturer turns out to have no rate, the dialog goes back to the base currency and says so ("<manufacturer>'s currency EUR has no exchange rate, so the order is left in GBP") instead of switching silently.
- A rate that could not be read because of a temporary fault no longer marks the currency as having no rate for the rest of the dialog; the message asks you to pick the currency again.
- Reorder report: a run that created nothing while a rate lookup failed now fails even if other products were only skipped for a missing rate. The skipped list is shown and logged on a failed run too. Error text is shortened (database internals removed), products with the same error are listed together, and the activity log gets one error entry per run instead of one per product.
- Picking a manufacturer for one product no longer stops the next product's last-manufacturer pre-fill.
