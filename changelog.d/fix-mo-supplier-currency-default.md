### Manufacturing: order currency follows the manufacturer more safely
- New order dialog: the currency defaults from the manufacturer, including the last-used manufacturer pre-filled when you pick a product, and a manufacturer with no usable currency puts the base currency back.
- The default applies only until you pick a currency yourself, and only to a currency that has a usable rate (otherwise Create would be blocked). The form shows "Currency set from <manufacturer>".
- Reorder report: a product skipped for a missing rate now shows the reason in the skipped note and activity log, a failing rate lookup skips that product instead of aborting the run, and the created-order activity records the rate provenance.
