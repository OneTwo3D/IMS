### The shop can no longer answer a helper plugin read from its page cache (WooCommerce, FX rates)

- A page cache on the shop can no longer make the onetwoInventory Helper plugin's signed reads answer with an old stored response. Plugin 1.5.4 marks every answer of its REST routes (successes and refusals) and the invoice PDF as never cacheable, and IMS adds a new random query parameter to each read. **The helper plugin has to be updated on the shop for the shop part to work** (purge the shop's cache once afterwards); the IMS part works with the plugin the shop runs now.
- With the exchange-rate source set to Aelia, IMS now warns (activity log and administrator notification) when Aelia's own update time is more than 48 hours old at read time. The rates are still stored and used.
