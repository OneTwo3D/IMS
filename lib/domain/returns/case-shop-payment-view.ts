/** The shop refunds that wait for an answer on a return case: what was paid, what was asked, and which answers fit. Writes nothing. */
import type { Prisma } from '@/app/generated/prisma/client'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { readCaseShopState } from '@/lib/domain/sales/shop-refund-case-link'
import { readOpenShopQuestions } from '@/lib/domain/sales/shop-refund-question'

export type CaseShopPayment = {
  parkId: string
  wcRefundId: string
  /** What the shop paid, VAT included, order currency. */
  paid: string
  storeCredit: boolean
  choices: Array<{
    refundId: string
    /** What the case asked, VAT included; null when it cannot be worked out. */
    asked: string | null
    waiting: boolean
    canPay: boolean
    restFollows: string | null
  }>
}

export async function readCaseShopPayments(client: Prisma.TransactionClient, orderId: string, caseId: string): Promise<CaseShopPayment[]> {
  const parks = await readOpenShopQuestions(client, [orderId])
  if (parks.length === 0) return []
  // Every case of the order that ever asked for a refund shows the question, also after that request was withdrawn: it must stay answerable.
  // soft-delete exception: a withdrawn request is a deleted refund of the case.
  if ((await client.salesOrderRefund.count({ where: { returnCaseId: caseId } })) === 0) return []
  const state = await readCaseShopState(client as never, orderId)
  const mine = state ? [...state.waiting, ...state.paidInShop].filter((entry) => entry.caseId === caseId) : []
  const { currency } = await client.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { currency: true } })
  const digits = currencyMinorUnits(currency)
  return parks.flatMap((park) => {
    if (park.amount === null) return []
    const paid = toDecimal(park.amount).abs().toDecimalPlaces(digits)
    const storeCredit = park.storeCredit
    return [{
      parkId: park.id,
      wcRefundId: park.wcRefundId,
      paid: paid.toFixed(digits),
      storeCredit,
      choices: storeCredit ? [] : mine.map((entry) => {
        const equal = entry.gross !== null && paid.equals(entry.gross)
        return {
          refundId: entry.refundId,
          asked: entry.gross?.toFixed(digits) ?? null,
          waiting: entry.waiting,
          canPay: entry.gross !== null && (entry.waiting || equal),
          restFollows: entry.waiting && entry.gross !== null && paid.lt(entry.gross) ? entry.gross.sub(paid).toFixed(digits) : null,
        }
      }),
    }]
  })
}
