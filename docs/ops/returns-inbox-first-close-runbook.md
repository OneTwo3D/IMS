# Returns inbox: correcting a mistaken first close

A Mintsoft returns inbox row remembers when it was first closed as **Replaced** or **Refunded only** (`wms_returns_inbox.first_closed_at`). The app never clears it, and re-closing does not move it. If an operator closed the wrong parcel by mistake, the only remedy is a data fix by an administrator. It is possible only when the mistake is caught **before any refund** was made for that order. Once a refund exists after the first close, the hold is permanent by design: clearing the time would let the row prove a refund it did not exist for.

Do this on the database the services use. Find the row id by `"externalReturnId"` (quoted, the column has no snake_case name).

The check is deliberately wider than the parcel ledger's own inputs, so it can only refuse too much, never too little. It looks at the whole order, not one product, so kit refunds (booked by component), refund lines without a product, and return documents are all covered. Any one of these, created at or after the first close, blocks the fix:

- a refund of the order that is not deleted;
- a return document (return expectation) of the order;
- a `RETURN_INBOUND` stock movement booked against any refund of the order.

## 1. Read-only check

```sql
SELECT id, "externalReturnId", status, first_closed_at, "resolvedAt", "orderId", "productId"
FROM wms_returns_inbox
WHERE "externalReturnId" = '<return id>' AND connector = 'mintsoft';

-- Anything that blocks the fix. Expect 0 rows.
SELECT 'refund' AS kind, r.id, r."createdAt" AS at
FROM wms_returns_inbox i JOIN sales_order_refunds r ON r."orderId" = i."orderId"
WHERE i.id = '<row id>' AND r.deleted_at IS NULL AND r."createdAt" >= i.first_closed_at
UNION ALL
SELECT 'return document', e.id, e.created_at
FROM wms_returns_inbox i JOIN return_expectations e ON e.order_id = i."orderId"
WHERE i.id = '<row id>' AND e.created_at >= i.first_closed_at
UNION ALL
SELECT 'stock movement', m.id, m."createdAt"
FROM wms_returns_inbox i
JOIN sales_order_refunds r ON r."orderId" = i."orderId"
JOIN stock_movements m ON m.type = 'RETURN_INBOUND' AND m."referenceType" = 'SalesOrderRefund' AND m."referenceId" = r.id
WHERE i.id = '<row id>' AND m."createdAt" >= i.first_closed_at;
```

If any row comes back, stop and leave the row alone: the refund stays unproven and its unit stays held.

## 2. Guarded update (check and clear in one statement)

The same test is repeated inside the UPDATE, so a refund committed between step 1 and step 2 is still caught. A refund still being saved at that exact moment is not visible to the UPDATE, so always run step 3 afterwards. Zero rows updated means the row changed or something now blocks it: repeat step 1.

```sql
UPDATE wms_returns_inbox i
SET first_closed_at = NULL
WHERE i.id = '<row id>'
  AND i.connector = 'mintsoft'
  AND i.first_closed_at = '<first_closed_at from the check>'
  AND NOT EXISTS (SELECT 1 FROM sales_order_refunds r WHERE r."orderId" = i."orderId" AND r.deleted_at IS NULL AND r."createdAt" >= i.first_closed_at)
  AND NOT EXISTS (SELECT 1 FROM return_expectations e WHERE e.order_id = i."orderId" AND e.created_at >= i.first_closed_at)
  AND NOT EXISTS (
    SELECT 1 FROM sales_order_refunds r JOIN stock_movements m ON m.type = 'RETURN_INBOUND' AND m."referenceType" = 'SalesOrderRefund' AND m."referenceId" = r.id
    WHERE r."orderId" = i."orderId" AND m."createdAt" >= i.first_closed_at);
```

One row updated means done. After this the next Replaced or Refunded only close stamps a fresh first close.

## 3. Re-check after the update

Wait a few seconds, then run the step 1 check again with the old `first_closed_at` value in place of `i.first_closed_at`. If any row comes back, a refund was saved while the update ran: put the old value back straight away:

```sql
UPDATE wms_returns_inbox SET first_closed_at = '<first_closed_at from the check>'
WHERE id = '<row id>' AND first_closed_at IS NULL;
```
