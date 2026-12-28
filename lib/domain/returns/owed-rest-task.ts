/**
 * A SECOND REQUEST STILL OWED ON AN ORDER THAT WAS CANCELLED. IMS cannot refund a cancelled order, so the money can only be paid back by
 * hand: an operator task on the order says how much and what to do. The cancel itself is never refused.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { owedRests, REST_EVENT_CODES, restName, type RestName } from '@/lib/domain/returns/owed-rest'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { raiseWmsOperatorTask } from '@/lib/domain/wms/operator-tasks'

/** Not a warehouse query: the reason is the existing refund note, told apart by its connector and `payload.kind`. */
export const OWED_REST_TASK = { connector: 'ims', reason: 'REFUND_NOTE', kind: 'owed_rest' } as const

export const owedRestTaskKey = (caseId: string, name: string): string => `${caseId}:${name}`

type Intent = RestName & {
  lines: ReadonlyArray<{ totalForeign: number }>
  discount?: ReadonlyArray<{ foreign: number }>
  /** What it comes to with VAT, where that was worked out when it was recorded. */
  grossForeign?: string
}

/** The rest is requested or dropped: its task, if one is open, is settled, so nobody also pays it by hand. */
export async function settleOwedRestTask(tx: Prisma.TransactionClient, rest: { orderId: string; caseId: string; name: string; actorId: string | null }): Promise<void> {
  await tx.wmsOperatorTask.updateMany({
    where: { orderId: rest.orderId, connector: OWED_REST_TASK.connector, reason: OWED_REST_TASK.reason, externalOrderId: owedRestTaskKey(rest.caseId, rest.name), status: 'OPEN' },
    data: { status: 'DONE', doneAt: new Date(), doneBy: rest.actorId },
  })
}

/** Raise a task for every rest still owed on this order. Once per rest. The caller holds the order lock and knows the order is cancelled. */
export async function raiseOwedRestTasks(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const cases = await tx.returnCase.findMany({
    where: { orderId, events: { some: { code: { in: [...REST_EVENT_CODES] } } } },
    orderBy: { number: 'asc' },
    select: {
      id: true, number: true,
      events: { where: { code: { in: [...REST_EVENT_CODES] } }, orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true, data: true } },
      order: { select: { orderNumber: true, externalOrderNumber: true, currency: true } },
    },
  })
  if (cases.length === 0 || !(await readReturnCasesEnabled(tx))) return
  for (const found of cases) {
    for (const intent of owedRests<Intent>(found.events)) {
      const net = intent.lines.reduce((sum, line) => sum.add(toDecimal(line.totalForeign)), toDecimal(0))
        .sub((intent.discount ?? []).reduce((sum, part) => sum.add(toDecimal(part.foreign)), toDecimal(0)))
      const amount = intent.grossForeign
        ? `${intent.grossForeign} ${found.order.currency} including VAT`
        : `${net.toFixed(currencyMinorUnits(found.order.currency))} ${found.order.currency} without VAT`
      const label = found.order.orderNumber ?? found.order.externalOrderNumber ?? orderId
      await raiseWmsOperatorTask(tx, {
        connector: OWED_REST_TASK.connector,
        orderId,
        externalOrderId: owedRestTaskKey(found.id, restName(intent)),
        reason: OWED_REST_TASK.reason,
        dedupeBasis: `owed-rest:${owedRestTaskKey(found.id, restName(intent))}`,
        queryText: withLedgerCheck(
          `Order ${label} is cancelled, and return case ${found.number} still had ${amount} to refund to the customer. IMS cannot refund a cancelled order. ` +
          'Pay this back to the customer by hand and correct the accounting system by hand, then press "Do not pay the rest" on the case.',
        ),
        payload: { orderNumber: found.order.orderNumber, externalOrderNumber: found.number, kind: OWED_REST_TASK.kind },
      })
    }
  }
}
