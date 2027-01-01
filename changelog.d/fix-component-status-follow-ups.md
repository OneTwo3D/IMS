### Fixed

- **Repeated shop deliveries no longer pile up status writes while product sync is off.** A waiting "switch this product off (or on) in the shop" job is replaced by the newer one, so one waits per product.
- **The stock count selection window shows every status that is not Active** (Draft, End of life, Archived, Component), not only Archived.
- **Sales Statistics, Inventory Statistics and Product Profitability show product statuses in words** (for example End of life), as the rest of the program does, including in the status filter.
