### Archiving a product marks it discontinued in Mintsoft

- A product that becomes Archived (product editor, CSV import or bulk edit, automatic archive) is marked discontinued in Mintsoft, each variation on its own. End of life, Draft and Component send nothing.
- Only a product Mintsoft holds no stock of is marked. With stock on hand or no stock record the change waits and is looked at again every 6 hours, with a warning on the product.
- Back from Archived removes the mark only where IMS set it. Bundles and products without a Mintsoft link are left alone.
- Archiving by someone without the sync permission queues nothing for Mintsoft, and nothing catches the product up later.
- Queued in the integration outbox (`mintsoft/product.discontinue`), sent by the `mintsoft-webhook-sweeper` cron, retried, and parked on Sync > Exceptions after 8 attempts. With the producer hold enforced and step M not live it is recorded as a shadow and not sent.
- The writer-ownership row `mintsoft / product.discontinue` now covers the application as well as the first-load command.
- Migration (expand-only): new columns `wms_product_links.discontinuedByImsExternalId` and `discontinueUnconfirmedAt`.
