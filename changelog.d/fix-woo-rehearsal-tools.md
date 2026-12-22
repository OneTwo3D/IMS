### WooCommerce import rehearsal and recorder

- `rehearse:woo-import` is now RED when a sales invoice is held or a tax rate is substituted, even if every order imports with the right total. A new `--tax-map` option gives a recorded-store replay the tax mappings the deployment will hold.
- `record:woo-store` no longer refuses a recording because a county repeats the city or an address line. The county / state is now recorded only when it is a known region code, and blank otherwise.
- `record:woo-store` keeps the discount type of a coupon, so a replay no longer refuses orders that used one. The coupon code and id are still replaced.
