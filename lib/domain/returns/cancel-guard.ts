/**
 * AN OPERATOR'S CANCEL AGAINST A RETURN CASE. A refund of a cancelled order cannot be made (cancelled-order-refund.ts), so
 * cancelling a paid order while an approved case still has money to give back would leave that money with no way out. The
 * cancel is refused until the refund is requested. The shop's own cancel has happened already and is never refused.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  factsLineIds, neverShippingLineIds, onlyAStopBlocksRefund, payableQty, stageFactsOf, unstoppedQty, RETURN_CASE_FACTS_SELECT, type StageFacts,
} from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'

/** Money the case still owes that a refund request can take, also for units whose goods have not arrived. */
function owesRequestableMoney(facts: StageFacts): boolean {
  return facts.amountsOutstanding || facts.lines.some((line) => line.moneyLeft !== false
    && payableQty({ ...line, payBeforeGoods: true }).gt(0)
    && (line.route !== 'RETURN' || line.approvedQty.sub(line.refundedQty).sub(line.notArrivedQty).gt(toDecimal(0))))
}

/** Money the case still owes that no requested refund covers. */
function owesUnrequestedMoney(facts: StageFacts): boolean {
  return Boolean(facts.restOwed) || owesRequestableMoney(facts)
}

/** What to do about it, naming the action the case page offers now (access.ts). `now` reads the order as it is. */
function wayOut(number: string, cancelled: StageFacts, now: StageFacts): string {
  const requestable = owesRequestableMoney(cancelled)
  const stopFirst = requestable ? onlyAStopBlocksRefund(now) : now.lines.some((line) => unstoppedQty(line).gt(0))
  const what = requestable ? 'money to pay back' : 'the rest of a payment to pay back'
  const start = `Return case ${number} still has ${what}.`
  if (now.openQuestion) return `${start} Answer the question on the case first, then cancel the order once nothing is left to pay.`
  if (stopFirst) return `${start} Press "Confirm stopped" on the case, ${requestable ? 'request that refund, ' : ''}then cancel the order.`
  if (requestable) return `${start} Request that refund first, then cancel the order.`
  return `${start} IMS tries again by itself; if it cannot, press "Do not pay the rest" on the case. Then cancel the order.`
}

/** Why the order cannot be cancelled by hand, or null. The caller holds the order lock. */
export async function caseMoneyCancelRefusal(tx: Prisma.TransactionClient, orderId: string): Promise<string | null> {
  const cases = await tx.returnCase.findMany({
    where: {
      orderId, decidedAt: { not: null }, rejectedAt: null, withdrawnAt: null, replacementOrderId: null,
      order: { OR: [{ paidAt: { not: null } }, { payments: { some: { refundId: null } } }] },
    },
    select: { ...RETURN_CASE_FACTS_SELECT, number: true },
    orderBy: { number: 'asc' },
  })
  if (cases.length === 0 || !(await readReturnCasesEnabled(tx))) return null
  const neverShips = await neverShippingLineIds(tx, factsLineIds(cases))
  // Read as the cancelled order will be read: no unit ships any more, and a unit that cost nothing owes nothing.
  const owing = cases.find((row) => owesUnrequestedMoney(stageFactsOf({ ...row, order: { ...row.order, status: 'CANCELLED' } }, neverShips)))
  return owing ? wayOut(owing.number, stageFactsOf({ ...owing, order: { ...owing.order, status: 'CANCELLED' } }, neverShips), stageFactsOf(owing, neverShips)) : null
}
