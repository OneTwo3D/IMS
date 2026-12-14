### Store-credit lost-allocation row can no longer be lost (Xero)
- The WMS watchdog no longer auto-closes a lost store-credit allocation row (`SC_ALLOCATION_UNRECORDED`) because the order shipped, completed or was refunded. It closes only when an operator marks it handled.
- The "credit note applied, record could not be written" note now has its own low-severity row (`SC_ALLOCATION_RECORD_UNWRITTEN`) and appends per invoice, so it never overwrites or downgrades an open lost-allocation row.
- A handled lost-allocation row keeps naming the invoices it covered when it is reopened, and an open row keeps an invoice whose flagged entry was not written, so an allocation already seen is not raised again as lost.
- A new lost invoice added to a row that already alerted clears the alert stamp, so the new invoice alerts. Behaviour with `xero_store_credit_settlement_enabled` off is otherwise unchanged.
