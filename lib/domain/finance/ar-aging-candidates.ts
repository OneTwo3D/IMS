import type { db } from '@/lib/db'
import { INVOICED_BASIS_EXCLUDED_STATUSES } from '@/lib/domain/sales/invoiced-revenue-basis'

export type RawQueryClient = Pick<typeof db, '$queryRaw'>

/**
 * The next page of order ids the AR aging report still has to evaluate: every order except those the database can PROVE are settled.
 *
 * This is not a second reading of what is owed. `receivableBalance` stays the only judge of every order returned here, and an order is
 * left out only when it could not change anything in the report. All of these must hold, and a row that fails or cannot answer any of
 * them is returned:
 *  - it has an invoice date or a paid date (otherwise it is counted in the approximate-date notice, settled or not);
 *  - it was held as paid at the cutoff, read from the paid history exactly as `paidAtAsOf` reads it;
 *  - it has no live credit note, so no credit to value or to fail to place;
 *  - no part of its payment was ever recorded as removed from the ledger;
 *  - every payment on it is a non-negative receipt in the order's own currency (no cash paid back, nothing to convert);
 *  - its payments, of any date, add up to no more than the order total (more would be a customer credit balance);
 *  - its totals are ordinary non-negative amounts.
 * With those, receipts equal the invoice and the balance is nil and exact. A change to `receivableBalance` or to what the report counts
 * must be reflected here; tests/db/ar-aging-settled-filter.test.ts compares the report with and without this filter.
 *
 * Orders that cannot be in the report at all are left out first, so no history is looked up for them: draft and cancelled ones, ones
 * with no invoice reference, and ones dated after the cutoff. That is deliberately LOOSER than `invoicedInPeriodWhere` (it does not ask
 * where an invoice number came from); the caller still applies that condition to these ids.
 */
export async function arAgingCandidateOrderIds(
  client: RawQueryClient,
  params: { asOf: Date; afterId: string; take: number },
): Promise<string[]> {
  // Timestamps are stored as UTC without a zone.
  const asOf = params.asOf.toISOString()
  const rows = await client.$queryRaw<Array<{ id: string }>>`
    SELECT o.id
    FROM sales_orders o
    WHERE o.id > ${params.afterId}
      AND o.status::text <> ALL(${[...INVOICED_BASIS_EXCLUDED_STATUSES]}::text[])
      AND (o.accounting_invoice_id IS NOT NULL OR o."invoiceNumber" IS NOT NULL)
      AND COALESCE(o."invoicedAt", o."paidAt", o."createdAt") <= (${asOf}::timestamptz AT TIME ZONE 'UTC')
      AND NOT COALESCE(
        (o."invoicedAt" IS NOT NULL OR o."paidAt" IS NOT NULL)
        AND o."totalBase" >= 0 AND o."totalBase" <> 'NaN'
        AND o."totalForeign" > 0 AND o."totalForeign" <> 'NaN'
        AND (
          CASE
            WHEN NOT EXISTS (SELECT 1 FROM sales_order_paid_events e WHERE e.order_id = o.id) THEN o."paidAt"
            WHEN EXISTS (SELECT 1 FROM sales_order_paid_events e WHERE e.order_id = o.id AND e.effective_at <= (${asOf}::timestamptz AT TIME ZONE 'UTC'))
              THEN (SELECT e.paid_at FROM sales_order_paid_events e WHERE e.order_id = o.id AND e.effective_at <= (${asOf}::timestamptz AT TIME ZONE 'UTC') ORDER BY e.id DESC LIMIT 1)
            ELSE (SELECT e.previous_paid_at FROM sales_order_paid_events e WHERE e.order_id = o.id ORDER BY e.id ASC LIMIT 1)
          END
        ) <= (${asOf}::timestamptz AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT 1 FROM sales_order_refunds r WHERE r."orderId" = o.id AND r.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM payment_removal_reconciliations x WHERE x.order_id = o.id)
        AND NOT EXISTS (
          SELECT 1 FROM payments p
          WHERE p."orderId" = o.id AND (p."refundId" IS NOT NULL OR p.currency <> o.currency OR p.amount < 0 OR p.amount = 'NaN')
        )
        AND COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p."orderId" = o.id), 0) <= o."totalForeign",
        false
      )
    ORDER BY o.id ASC
    LIMIT ${params.take}
  `
  return rows.map((row) => row.id)
}

