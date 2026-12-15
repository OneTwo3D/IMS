# Returns inbox: correcting a mistaken first close

A Mintsoft returns inbox row remembers when it was first closed as **Replaced** or **Refunded only** (`wms_returns_inbox.first_closed_at`). The app never clears it, and re-closing does not move it. If an operator closed the wrong parcel by mistake, the only remedy is a data fix by an administrator, and it is safe only when no refund was booked for that order and product between the first close and now. Otherwise clearing the time would let the row prove a refund it did not exist for.

Do this on the database the services use. Use the row id shown for the return (or find it by `external_return_id`).

## 1. Read-only check

Look at the row and the refunds made since the first close. Both queries must be run, and the second must return no rows.

```sql
SELECT id, "externalReturnId", status, first_closed_at, "resolvedAt", "orderId", "productId"
FROM wms_returns_inbox
WHERE id = '<row id>' AND connector = 'mintsoft';

-- Refunds of the same order and product created at or after the first close. Expect 0 rows.
SELECT r.id, r."createdAt"
FROM wms_returns_inbox i
JOIN sales_order_refunds r ON r."orderId" = i."orderId"
JOIN sales_order_refund_lines l ON l."refundId" = r.id AND l."productId" = i."productId"
WHERE i.id = '<row id>' AND r."createdAt" >= i.first_closed_at;
```

If any refund row comes back, stop: the refund stays unproven by design and its unit stays held. Do not change the row. The table and column names follow `prisma/schema.prisma` (`WmsReturnsInbox`, `SalesOrderRefund`, `SalesOrderRefundLine`); if a release renames any, adapt the check before running it.

## 2. Guarded update

Only after the check returned no refunds. The guard repeats the first-close value you saw, so a row that changed in the meantime is left alone.

```sql
UPDATE wms_returns_inbox
SET first_closed_at = NULL
WHERE id = '<row id>'
  AND connector = 'mintsoft'
  AND first_closed_at = '<first_closed_at from the check>';
```

One row updated means done. Zero rows means the row changed since the check: repeat from step 1. After this the next Replaced or Refunded only close stamps a fresh first close.
