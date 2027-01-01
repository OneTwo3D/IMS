### Added

- **Product label fields for the scanner app.** The scanner API's product card now carries the country of origin, manufacturer and manufacturer city for a printed label; a variant takes what it lacks from its parent. A country of origin that IMS stored as a stand-in, because the shop had none, is never given.
- **Manufacturer and Manufacturer city on the product page** (read only), copied from the shop's `pa_manufacturer` and `pa_manufacturer-city` attributes. Run one full WooCommerce product sync after the upgrade: the normal sync reads only products that changed.
