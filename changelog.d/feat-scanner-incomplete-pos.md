### Scanner API: incomplete purchase orders and "coming later" (mobile)

- Scanner API: `GET /pos/incomplete` lists what is still outstanding on partly received orders into a warehouse the IMS runs itself, `POST /pos/lines/:poLineId/short` notes a short line as coming later (books nothing), and `shortResolutions` is in `GET /meta`. The purchase order page shows the note on its line.
- Receiving a transfer: a negative cost in the dispatch snapshot is now refused with its own message instead of a server error.
