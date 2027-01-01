/**
 * CREATING A SALES ORDER, as the two steps any caller takes: the order (with the invoice it owes) inside the caller's transaction, and its stock allocation after the commit. Moved out of
 * createSalesOrder in app/actions/sales.ts. Permission, validation, pricing, the order number's minting, the activity entry and the page refresh stay with the caller; this is not a server action.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { lockCustomerForOrderLink } from '@/lib/domain/erasure/customer-link'
import { claimDocumentNumber } from '@/lib/domain/numbering/mint'
import { withProductGiftCardMark } from '@/lib/domain/sales/gift-card-product'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { queueSalesInvoiceForOrder } from '@/lib/domain/sales/sales-invoice-queue'
import { lockOrderNamedTaxRate, resolveLinesTaxRates } from '@/lib/tax/writable-tax-rate'

export const ORDER_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

/** A line of a new order. Its coupon part is required: NULL reads as "the whole discount is the coupon's" (rows that existed before the column), so every writer says what it is, 0 where no coupon took anything. */
export type NewOrderLine = Prisma.SalesOrderLineUncheckedCreateWithoutOrderInput & {
  couponDiscountAmount: NonNullable<Prisma.SalesOrderLineUncheckedCreateWithoutOrderInput['couponDiscountAmount']>
}

export type NewOrderWrite = {
  /** Minted by the caller, in a transaction of its own committed first; claimed here. */
  orderNumber: string
  externalOrderNumber: string | null
  /** Null, not '', where there is none (the same for taxRateName). */
  customerId: string | null
  taxRateName: string | null
  /** The name matched no active rate when the caller resolved it (free text), so it is allowed to match none under the lock. */
  allowMissingTaxRate: boolean
  /** The rest of the order's columns. No paid state: that is written only as literal data beside recordPaidStateChange. */
  data: Omit<Prisma.SalesOrderUncheckedCreateInput, 'orderNumber' | 'externalOrderNumber' | 'customerId' | 'taxRateName' | 'lines' | 'paidAt' | 'unregisteredPaidAt'>
  /** A retired tax rate id on a line is replaced ON these objects, which are the ones written. */
  lines: NewOrderLine[]
  /** True for a live order, false for a draft. */
  queueInvoice: boolean
  /** The lines already say which of them are gift cards, as decided earlier (a webshop checkout, when it started): the product's mark as it is now is not asked, and a line that says nothing stays so. */
  giftCardDecided?: true
}

/** The order, its lines and, for a live order, its queued invoice, all in the caller's transaction (run it with ORDER_TX_OPTIONS): everything commits together or nothing is saved. */
export async function createSalesOrderInTx<S extends Prisma.SalesOrderSelect>(
  tx: Prisma.TransactionClient,
  write: NewOrderWrite,
  select: S,
): Promise<Prisma.SalesOrderGetPayload<{ select: S }>> {
  const { orderNumber, externalOrderNumber } = write
  // The type of `data` leaves the paid columns out, but it can't see keys that arrive from a spread; this check does. A paid date without provenance can later read as a removed payment.
  for (const key of ['paidAt', 'unregisteredPaidAt']) {
    if (Object.hasOwn(write.data, key)) throw new Error(`A new order's data may not set ${key}: a paid date is written only beside recordPaidStateChange`)
  }
  await claimDocumentNumber(tx, 'sales_order', orderNumber)
  if (externalOrderNumber) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sales_orders.external_order_number:${externalOrderNumber}`}))`
    const existing = await tx.salesOrder.findFirst({
      where: { externalOrderNumber },
      select: { id: true },
    })
    if (existing) throw new Error(`Order ${externalOrderNumber} already exists`)
  }

  // The rates this order rests on are locked FIRST, in one statement in id order (the lock order of lib/tax/writable-tax-rate.ts): the lines' rates and the ACTIVE rate the header names (the tax
  // import's deactivateAbsent re-counts the orders naming a rate under FOR UPDATE). A rate that was found active above and is gone now was deactivated in between: this throws, and the order is
  // not written naming it. A name that matched no active rate when it was resolved (free text) is allowed to match none.
  await lockOrderNamedTaxRate(tx, write.taxRateName, { lineRateIds: write.lines.map((l) => l.taxRateId), allowMissing: write.allowMissingTaxRate })
  // A supplied rate id that a tax re-key retired is resolved to its replacement; a plainly inactive one is refused (lib/tax/writable-tax-rate.ts), under the row share lock the apply waits on.
  await resolveLinesTaxRates(tx, write.lines)
  // A line that does not say whether it sold a gift card takes its product's mark (lib/domain/sales/gift-card-product.ts), unless the writer has decided already. After the line above, which writes on the objects given.
  const lines = write.giftCardDecided ? write.lines : await withProductGiftCardMark(tx, write.lines)
  // An erased customer is never linked to a new order (lock + re-read; see lib/domain/erasure/customer-link.ts).
  await lockCustomerForOrderLink(tx, write.customerId)
  return tx.salesOrder.create({
    data: {
      // `data` first: a key that arrives in it through a spread (TypeScript does not check those) never replaces a value claimed or locked above.
      ...write.data,
      externalOrderNumber,
      orderNumber,
      customerId: write.customerId,
      taxRateName: write.taxRateName,
      lines: { create: lines },
    },
    // The id is always read: the invoice below is queued for it.
    select: { ...select, id: true } as Prisma.SalesOrderSelect & { id: true },
  }).then(async (written) => {
    // A LIVE order is invoiced the moment it is created, and nothing downstream can repair an order that is live with no invoice. So the invoice is built from the
    // rows just written and QUEUED INSIDE this transaction: it is reconciled to the order's total, and a mismatch, an unmapped account or a refused enqueue throws,
    // the order is rolled back and nothing is saved. (A draft is invoiced when it is finalised, in the same way.)
    if (write.queueInvoice) {
      await lockSalesOrder(tx, written.id)
      await queueSalesInvoiceForOrder(written.id, { client: tx as unknown as typeof db, enqueueInTx: true })
    }
    return written as unknown as Prisma.SalesOrderGetPayload<{ select: S }>
  })
}

/** The stock allocation of an order that has just been committed live. Never throws for a shortfall: what was not allocated comes back as warnings. */
export async function allocateNewOrder(
  order: { id: string; reference: string },
  options?: { internalBypassToken?: symbol; onReconciledInTx?: (tx: Prisma.TransactionClient) => Promise<void> }, // the latter runs in the allocation's transaction
): Promise<{ warnings: string[] }> {
  const warnings: string[] = []
  // DESIGN: the order and its invoice are created atomically (above); allocation is a SEPARATE step and may legitimately leave the order unallocated or
  // short (a backorder), exactly as a WooCommerce import is invoiced before it is allocated. What must not happen is for that to be silent. The allocator never
  // throws (it returns its answer), so the answer is read here: a shortfall or a failure is returned to the form as a warning (shown to the operator), and the
  // allocator's own activity entry ('allocation_failed' / 'backorder_recorded', on the order's activity log) records it; where the allocator wrote none
  // (it bailed before its transaction, or its transaction failed) an entry is written here so the order is never left unallocated without a trace.
  try {
    const { autoAllocateOrder } = await import('@/app/actions/allocation')
    const allocation = await autoAllocateOrder(order.id, options)
    if (!allocation.success) {
      const reason = allocation.error ?? 'no stock was available'
      warnings.push(`stock was NOT allocated to the order (${reason}); the order stays unallocated and waits for stock`)
      if (allocation.committed !== true) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: order.id,
          action: 'allocation_failed',
          tag: 'sales',
          level: 'WARNING',
          description: `Stock allocation did not complete for newly created order ${order.reference}: ${reason}`,
          metadata: { orderNumber: order.reference, error: reason },
        })
      }
    } else if ((allocation.unallocatedQty ?? 0) > 0) {
      warnings.push(`${allocation.unallocatedQty} unit(s) could not be allocated and are on backorder`)
    }
  } catch (allocationError) {
    warnings.push(`stock was NOT allocated to the order (${String(allocationError)})`)
  }
  return { warnings }
}
