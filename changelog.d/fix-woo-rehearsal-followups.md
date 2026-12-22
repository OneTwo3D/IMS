### Fixed

- WooCommerce import rehearsal: a recorded store now keeps what a replay needs to judge store-credit orders (legacy `coupon_data` and `smart_coupons_contribution`, with coupon codes replaced) and IOSS / DDP orders (the plugin's VAT account and conversion record). Record the store again to use this.
- WooCommerce import rehearsal: the recorder now keeps only listed or strictly shaped values; product names, shipping and fee titles, tax labels and payment method titles are replaced by fixed words.
- WooCommerce import rehearsal: `--tax-map` entries that split one IMS rate's fields are applied together, and tax rate ids named only on item, shipping or fee lines are counted in the findings.
- WooCommerce import rehearsal: new `--vat-settings <file>` gives a replay the deployment's EU VAT settings, so scheme orders are no longer always held.
