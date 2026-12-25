/** What approving an open case can still choose, per case line: the figures approval itself counts with (service.ts). */
import type { Prisma } from '@/app/generated/prisma/client'
import { computeAvailability, readCaseClaims, readOrderLineUnits, type LineUnits } from '@/lib/domain/returns/availability'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'

export type ApprovalOption = {
  caseLineId: string
  requested: number
  /** The most that can be approved in this one case line, whatever is chosen. */
  max: number
  /** Units that could be "do not send" and "comes back" on their own. Both above 0: a person may have to choose. */
  maxCancel: number
  maxReturn: number
  unreadable: boolean
}

export async function readApprovalOptions(
  client: Prisma.TransactionClient,
  found: { id: string; orderId: string; createdAt: Date; lines: ReadonlyArray<{ id: string; salesOrderLineId: string; componentProductId: string | null; requestedQty: unknown }> },
  units?: ReadonlyMap<string, LineUnits>,
): Promise<ApprovalOption[]> {
  if (found.lines.length === 0) return []
  const orderLines = units ?? await readOrderLineUnits(client, found.orderId)
  const claims = await readCaseClaims(client, found.orderId, found)
  return found.lines.map((line) => {
    const requested = toDecimal(line.requestedQty as never)
    const orderLine = orderLines.get(line.salesOrderLineId)
    const none = { caseLineId: line.id, requested: requested.toNumber(), max: 0, maxCancel: 0, maxReturn: 0, unreadable: orderLine?.unreadable ?? false }
    if (!orderLine || orderLine.unreadable) return none
    const free = computeAvailability(orderLine, claims)
    const upTo = (available: Decimal) => (requested.lt(available) ? requested : available).toNumber()
    if (line.componentProductId) {
      const part = upTo(free.component(line.componentProductId))
      return { ...none, max: part, maxReturn: part }
    }
    return { ...none, max: upTo(free.unshipped.add(free.shipped)), maxCancel: upTo(free.unshipped), maxReturn: upTo(free.shipped) }
  })
}
