### Customer order emails in the order's language (switched off)

- New setting **Settings > Sales > Customer e-mail language** (`customer_language_enabled`), off by default. With it on, the order confirmation, invoice, dispatch, part-shipment and delivered emails are written in the order's language (English, German, French or Spanish), with a plain-text version and without the document templates' header and footer notes. With it off the emails are unchanged.
- The order-language backfill now gives an order whose line text is held (invoiced, posted or refunded) its language, and leaves its lines alone.
- The return case texts use informal German and Spanish.
