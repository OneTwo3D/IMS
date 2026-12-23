### Quarantine in the handheld scanner, IMS side (scanners)

- Scanner API: `GET /api/mobile/v1/quarantine` lists the quarantine stock, oldest first, and `POST`/`DELETE /api/mobile/v1/quarantine/holds` place and end holds (a quantity with a reason). `GET /meta` gets `quarantine`.
- A hold reserves nothing. A move or write-off from the scanner cannot take held units; the IMS web pages are not limited.
- Expand-only migration: the table `quarantine_holds`.
