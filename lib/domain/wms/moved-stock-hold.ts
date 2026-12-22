import type { Prisma } from '@/app/generated/prisma/client'

// While a STOCK_MOVED operator task is open, the warehouse still holds an order whose reserved units a transfer took. IMS must not reallocate, amend
// or send that order: it could be fulfilled twice. Marking the task done lifts the hold.

/** The open hold, as a filter on an order's operator tasks. */
export const OPEN_MOVED_STOCK_TASK = { reason: 'STOCK_MOVED', status: 'OPEN' } satisfies Prisma.WmsOperatorTaskWhereInput

export const MOVED_STOCK_HOLD_REFUSAL =
  'A transfer moved stock reserved for this order after the warehouse had already received it. Change or cancel the warehouse order and mark the '
  + '"Stock moved" warehouse task done (Integrations, Exceptions) before allocating it again.'

export async function hasOpenMovedStockTask(client: Prisma.TransactionClient, orderId: string): Promise<boolean> {
  const order = await client.salesOrder.findUnique({ where: { id: orderId }, select: { wmsOperatorTasks: { where: OPEN_MOVED_STOCK_TASK, select: { id: true }, take: 1 } } })
  return (order?.wmsOperatorTasks?.length ?? 0) > 0
}
