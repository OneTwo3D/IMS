### A repeated quick move finishes lost follow-up work (Goods in and scanner)

- If the server stopped after a quick move was saved but before reservations were released or allocated and the store stock sync was queued, sending the same move again now does that work, from current stock. It moves nothing and writes no second Activity log entry for the move; the scanner's replies are unchanged.
- Sending the same bulk stock adjustment again no longer writes a second "Bulk adjusted" Activity log entry.
- A repeated scanner move or write-off no longer does follow-up work while the mobile API is switched off, or (write-off) while a needed PIN sign-in is missing or expired. It still answers success; the scheduled reallocation sweep and daily stock reconcile catch the work up.
