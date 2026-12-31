/**
 * WHAT A CUSTOMER MAY SEE OF THE RETURN CASES ON THEIR ORDERS. The only read for My account, the support view and the
 * support AI. It selects and returns customer fields only: never the staff note, a warehouse, a destination or a scrap
 * decision. The caller has already checked that the person owns the orders.
 */
import { customerLineText } from '@/lib/domain/sales/line-wording'
import type { Prisma, ReturnCaseKind, ReturnCaseOutcome, ReturnCaseStage } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { readRefundGrossFromLines } from '@/lib/domain/returns/refund-gross'
import { readRefundPayment } from '@/lib/domain/returns/refund-payment'
import { factsLineIds, neverShippingLineIds, outstandingGoodsQty, payableQty, stageFactsOf, unstoppedQty, RETURN_CASE_FACTS_SELECT, type StageFacts } from '@/lib/domain/returns/stage'
import { returnStateLanguage, returnStateText, type ReturnStateCode, type ReturnStateLanguage } from '@/lib/domain/returns/state-text'
import { DEFAULT_TIMEZONE } from '@/lib/format-datetime'

export type CustomerReturnItem = { salesOrderLineId: string; sku: string | null; description: string; qty: string }

export type CustomerReturnState = {
  code: ReturnStateCode
  /** Null only when the text needs an amount that is not known. */
  text: string | null
  items: CustomerReturnItem[]
  /** Set on the refunded states: what was paid, VAT included, and when. */
  amount: string | null
  currency: string | null
  date: Date | null
}

export type CustomerReturnCase = {
  orderId: string
  number: string
  kind: ReturnCaseKind
  receivedAt: Date
  decidedAt: Date | null
  refundDueAt: Date | null
  closedAt: Date | null
  states: CustomerReturnState[]
  /** What staff wrote for the customer about a refusal. */
  customerReason: string | null
  /** Where to send the goods, and how. Nothing stores them yet: always null. */
  returnAddress: string | null
  instructions: string | null
}

const LOCALES: Record<ReturnStateLanguage, string> = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' }

export type CustomerStateLine = { item: CustomerReturnItem; requestedQty: Decimal }

/** One group of items per state; the refunds of the case give their own states, each with its own amount. */
export function customerStates(input: {
  language: ReturnStateLanguage
  number: string
  currency: string
  stage: ReturnCaseStage
  outcome: ReturnCaseOutcome | null
  facts: StageFacts
  /** In the order of `facts.lines`. */
  lines: readonly CustomerStateLine[]
  refunds: ReadonlyArray<{ paid: boolean; paidAt: Date | null; paidGross: Decimal | null; storeCredit: boolean }>
}): CustomerReturnState[] {
  const { language, facts, lines } = input
  const states: CustomerReturnState[] = []
  const add = (code: ReturnStateCode, items: CustomerReturnItem[], paid?: { amount: Decimal | null; date: Date | null }) => {
    const existing = paid ? undefined : states.find((state) => state.code === code && state.date === null)
    if (existing) {
      existing.items.push(...items)
      return
    }
    const money = paid?.amount
      ? new Intl.NumberFormat(LOCALES[language], { style: 'currency', currency: input.currency }).format(paid.amount.toNumber())
      : null
    const date = paid?.date
      ? new Intl.DateTimeFormat(LOCALES[language], { day: 'numeric', month: 'long', year: 'numeric', timeZone: DEFAULT_TIMEZONE }).format(paid.date)
      : null
    states.push({
      code,
      // Nothing stores a return address yet, so no text may point at one.
      text: returnStateText(code, language, { rma: input.number, amount: money, date }, { hasReturnAddress: false }),
      items: [...items],
      amount: paid?.amount ? paid.amount.toFixed(2) : null,
      currency: paid ? input.currency : null,
      date: paid?.date ?? null,
    })
  }
  const approved = (index: number): CustomerReturnItem => ({ ...lines[index]!.item, qty: facts.lines[index]!.approvedQty.toFixed() })
  const asked = lines.map((line) => ({ ...line.item, qty: line.requestedQty.toFixed() }))

  if (input.outcome === 'WITHDRAWN_BY_CUSTOMER' || input.outcome === 'NO_REFUND') add('closed', asked)
  else if (input.outcome === 'REJECTED') add('declined', asked)
  else if (input.outcome === 'REPLACED') add('replaced', asked)
  else if (input.outcome === 'NOT_CHARGED') add('not_charged', asked)
  if (states.length > 0) return states
  // A decided case with an open question is to decide for staff only: the customer goes on seeing where the goods are.
  if (input.stage === 'TO_DECIDE' && !(facts.decided && facts.openQuestion)) {
    add('received', asked)
    return states
  }

  const goodsOutstanding = facts.lines.some((line) => outstandingGoodsQty(line).gt(0))
  for (const refund of input.refunds) {
    if (!refund.paid) {
      add('refund_preparing', [])
      continue
    }
    const code = refund.storeCredit ? 'refunded_credit' : goodsOutstanding ? 'refunded_send_back' : 'refunded'
    add(code, [], { amount: refund.paidGross, date: refund.paidAt })
  }
  if (input.stage === 'CLOSED') return states

  const anyArrived = facts.lines.some((line) => line.receivedQty.add(line.scrappedQty).gt(0))
  facts.lines.forEach((line, index) => {
    if (line.approvedQty.isZero()) return
    if (unstoppedQty(line).gt(0)) add('stopping', [approved(index)])
    else if (line.route === 'CANCEL') {
      if (payableQty(line).gt(0)) add('refund_preparing', [approved(index)])
    } else if (outstandingGoodsQty(line).gt(0)) {
      // A line already paid in full is told by the refunded state.
      if (line.refundedQty.lt(line.approvedQty)) add(anyArrived ? 'partly_arrived' : 'send_back', [approved(index)])
    } else if (payableQty(line).gt(0)) add('arrived', [approved(index)])
  })
  if (states.length === 0 && facts.amountsOutstanding) add('refund_preparing', [])
  if (states.length === 0 && input.stage === 'TO_DECIDE' && anyArrived) add('arrived', asked)
  return states
}

export async function customerReturnCases(
  orderIds: readonly string[],
  language: string,
  client: Prisma.TransactionClient = db,
): Promise<CustomerReturnCase[]> {
  if (orderIds.length === 0) return []
  const lang = returnStateLanguage(language)
  const rows = await client.returnCase.findMany({
    where: { orderId: { in: [...orderIds] } },
    orderBy: [{ createdAt: 'asc' }, { number: 'asc' }],
    select: {
      ...RETURN_CASE_FACTS_SELECT,
      number: true,
      kind: true,
      outcome: true,
      receivedAt: true,
      refundDueAt: true,
      customerReason: true,
      order: { select: { ...RETURN_CASE_FACTS_SELECT.order.select, currency: true } },
      lines: {
        orderBy: [{ salesOrderLineId: 'asc' }, { id: 'asc' }],
        select: {
          ...RETURN_CASE_FACTS_SELECT.lines.select,
          requestedQty: true,
          componentProductId: true,
          salesOrderLine: { select: { ...RETURN_CASE_FACTS_SELECT.lines.select.salesOrderLine.select, sku: true, description: true, customerDescription: true } },
        },
      },
    },
  })
  const componentIds = [...new Set(rows.flatMap((row) => row.lines.flatMap((line) => (line.componentProductId ? [line.componentProductId] : []))))]
  const components = new Map((componentIds.length === 0 ? [] : await client.product.findMany({ where: { id: { in: componentIds } }, select: { id: true, sku: true, name: true } }))
    .map((product) => [product.id, product]))
  const neverShips = await neverShippingLineIds(client, factsLineIds(rows))

  const grossOfRefund = await readRefundGrossFromLines(client, rows.flatMap((row) => row.refunds.map((refund) => refund.id)))

  return rows.map((row) => ({
    orderId: row.orderId,
    number: row.number,
    kind: row.kind,
    receivedAt: row.receivedAt,
    decidedAt: row.decidedAt,
    refundDueAt: row.refundDueAt,
    closedAt: row.closedAt,
    states: customerStates({
      language: lang,
      number: row.number,
      currency: row.order.currency,
      stage: row.stage,
      outcome: row.outcome,
      facts: stageFactsOf(row, neverShips),
      lines: row.lines.map((line) => {
        const part = line.componentProductId ? components.get(line.componentProductId) : undefined
        return {
          requestedQty: toDecimal(line.requestedQty),
          item: {
            salesOrderLineId: line.salesOrderLineId,
            sku: part ? part.sku : line.salesOrderLine.sku,
            description: part ? part.name : customerLineText(line.salesOrderLine),
            qty: '0',
          },
        }
      }),
      refunds: row.refunds.map((refund) => {
        const payment = readRefundPayment(refund, row.order, grossOfRefund.get(refund.id))
        return { paid: payment.paid, paidAt: payment.paidAt, paidGross: payment.paidGrossForeign, storeCredit: refund.storeCreditRefund }
      }),
    }),
    customerReason: row.outcome === 'REJECTED' ? row.customerReason : null,
    returnAddress: null,
    instructions: null,
  }))
}
