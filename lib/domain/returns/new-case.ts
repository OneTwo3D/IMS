/** What the "new case" form reads: the order search and one order's returnable lines. Writes nothing. */
import type { Prisma } from '@/app/generated/prisma/client'
import { readReturnableLines } from '@/lib/domain/returns/availability'
import { RETURN_CASE_ORDERS, canHaveReturnCase } from '@/lib/domain/returns/order-eligibility'

export type ReturnOrderHit = { id: string; number: string; customerName: string | null; currency: string; createdAt: Date }

const HIT_SELECT = { id: true, orderNumber: true, externalOrderNumber: true, customerName: true, currency: true, createdAt: true } as const

const toHit = (order: { id: string; orderNumber: string | null; externalOrderNumber: string | null; customerName: string | null; currency: string; createdAt: Date }): ReturnOrderHit => ({
  id: order.id,
  number: order.externalOrderNumber ?? order.orderNumber ?? order.id,
  customerName: order.customerName,
  currency: order.currency,
  createdAt: order.createdAt,
})

export async function searchReturnOrders(client: Prisma.TransactionClient, query: string): Promise<ReturnOrderHit[]> {
  const q = query.trim().slice(0, 100)
  if (q.length < 2) return []
  const contains = { contains: q, mode: 'insensitive' as const }
  const orders = await client.salesOrder.findMany({
    where: { ...RETURN_CASE_ORDERS, OR: [{ orderNumber: contains }, { externalOrderNumber: contains }, { customerName: contains }, { customerEmail: contains }] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 20,
    select: HIT_SELECT,
  })
  return orders.map(toHit)
}

export async function readNewCaseOrder(client: Prisma.TransactionClient, orderId: string) {
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      ...HIT_SELECT,
      status: true,
      isQuote: true,
      lines: { where: { OR: [{ externalFeeItemId: { not: null } }, { wclcFeeKind: { not: null } }] }, select: { id: true, description: true } },
      returnCases: { orderBy: { createdAt: 'asc' }, select: { id: true, number: true, stage: true } },
    },
  })
  if (!order || !canHaveReturnCase(order)) return null
  const [lines, reasons] = [
    await readReturnableLines(client, order.id),
    await client.returnReason.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } }),
  ]
  return {
    ...toHit(order),
    status: order.status,
    feeLines: order.lines,
    existing: order.returnCases,
    lines: lines.map((line) => ({ ...line, available: Number(line.unshipped) + Number(line.shipped) })),
    reasons,
  }
}

export type NewCaseOrder = NonNullable<Awaited<ReturnType<typeof readNewCaseOrder>>>
