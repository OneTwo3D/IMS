/**
 * The goods booked in on the return cases of an order (lib/domain/returns/goods-in.ts), as the OLD return routes need
 * to see them: units booked on a case are back, so no refund, returns-inbox item or return scan may bring them back
 * again. A receipt that was taken back counts for nothing. Imports nothing that could import the old routes back.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'

export type LiveCaseReceipt = {
  id: string
  productId: string
  qty: Decimal
  salesOrderLineId: string
  caseNumber: string
  unitCosts: Prisma.JsonValue
}

export async function readLiveCaseReceipts(client: Pick<Prisma.TransactionClient, 'returnCaseReceipt'>, orderId: string): Promise<LiveCaseReceipt[]> {
  const rows = await client.returnCaseReceipt.findMany({
    where: { reversedAt: null, caseLine: { returnCase: { orderId } } },
    select: {
      id: true, productId: true, qty: true, unitCosts: true,
      caseLine: { select: { salesOrderLineId: true, returnCase: { select: { number: true } } } },
    },
    orderBy: [{ bookedAt: 'asc' }, { id: 'asc' }],
  })
  return rows.map((row) => ({
    id: row.id,
    productId: row.productId,
    qty: toDecimal(row.qty),
    salesOrderLineId: row.caseLine.salesOrderLineId,
    caseNumber: row.caseLine.returnCase.number,
    unitCosts: row.unitCosts,
  }))
}
