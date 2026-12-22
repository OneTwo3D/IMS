### Xero chart refresh and invoice PDF escalation (accounting)

- The chart of accounts refresh (scheduled and on demand) now stores nothing unless a Xero connection was in place before the read and it is the one that answered. A disconnect, a connection to another organisation and a second disconnect during a refresh could previously store that organisation's chart.
- An invoice or credit note PDF that Xero keeps returning without a document Type now moves to needs attention after 14 days, with the usual activity log warning, instead of being retried daily for ever. The document is still never shown to the customer. A copy already stored is unaffected.
