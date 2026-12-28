/** Everything the case page shows about one return case. Writes nothing. */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { caseAmountShown, lineUnitsThatCount, returnCaseMoney } from '@/lib/domain/returns/amounts'
import { readApprovalOptions, type ApprovalOption } from '@/lib/domain/returns/approval'
import { readOrderLineUnits } from '@/lib/domain/returns/availability'
import { lineDiscountShares } from '@/lib/domain/returns/case-refund-money'
import { customerReturnCases } from '@/lib/domain/returns/customer-view'
import { caseWorkFacts, type ReturnCaseContext } from '@/lib/domain/returns/list'
import { returnCaseLateReasons, returnCaseNextStep } from '@/lib/domain/returns/next-step'
import { shopMakesRefund, shopRefundOf } from '@/lib/domain/returns/shop-steps'
import { readRefundGrossFromLines } from '@/lib/domain/returns/refund-gross'
import { readRefundPayment } from '@/lib/domain/returns/refund-payment'
import { readOwedCaseRests } from '@/lib/domain/returns/case-shop-payment-rest'
import { readCaseShopPayments } from '@/lib/domain/returns/case-shop-payment-view'
import { factsLineIds, neverShippingLineIds, onlyAStopBlocksRefund, readCasesAwaitingCancel, readStageFacts, unstoppedQty, RETURN_CASE_FACTS_SELECT } from '@/lib/domain/returns/stage'
import { businessDateYmd } from '@/lib/business-date'
import { readOrderStoreCredit, splitRefund, type RefundMoneySplit } from '@/lib/domain/sales/refund-money-split'
import { currencyMinorUnits } from '@/lib/domain/math/decimal'
import { RETURN_STATE_LANGUAGES, type ReturnStateCode, type ReturnStateLanguage } from '@/lib/domain/returns/state-text'

export type ReturnCaseDetail = NonNullable<Awaited<ReturnType<typeof readReturnCaseDetail>>>

/** The states whose text tells the customer what to send back. */
const INSTRUCTION_STATES: ReadonlySet<ReturnStateCode> = new Set(['send_back', 'partly_arrived', 'refunded_send_back'])

export type CustomerText = { texts: string[]; instructions: string | null }

export async function readReturnCaseDetail(client: Prisma.TransactionClient, caseId: string, context: ReturnCaseContext) {
  const row = await client.returnCase.findUnique({
    where: { id: caseId },
    include: {
      order: {
        select: {
          id: true, status: true, paidAt: true, storeCreditForeign: true, storeCreditAssessment: true, payments: { where: { refundId: null }, take: 1, select: { id: true } }, orderNumber: true, externalOrderNumber: true, customerId: true, customerName: true, currency: true, erasedAt: true,
          totalForeign: true, taxForeign: true, shippingForeign: true, discountAmount: true, taxRatePercent: true, discountTaxSplit: true, pricesIncludeVat: true,
          shoppingLinks: { select: { id: true } },
          lines: { select: { id: true, sku: true, description: true, taxForeign: true, totalForeign: true, taxRateId: true, externalFeeItemId: true, wclcFeeKind: true } },
        },
      },
      lines: {
        orderBy: [{ salesOrderLineId: 'asc' }, { id: 'asc' }],
        include: {
          reason: { select: { name: true } },
          receipts: { orderBy: { bookedAt: 'asc' } },
          salesOrderLine: { select: { sku: true, description: true, qty: true, totalForeign: true, taxForeign: true } },
        },
      },
      amounts: { orderBy: [{ kind: 'asc' }, { id: 'asc' }], include: { salesOrderLine: { select: { description: true, totalForeign: true, taxForeign: true } } } },
      events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] },
      refunds: {
        where: { deletedAt: null },
        orderBy: { refundedAt: 'asc' },
        select: {
          id: true, createdAt: true, creditNoteNumber: true, refundedAt: true, paymentState: true, settledAt: true, storeCreditRefund: true, totalForeign: true, totalsBasis: true,
          statedGrossForeign: true, storefrontAmountForeign: true, paidGrossForeign: true, settlementReference: true,
        },
      },
    },
  })
  if (!row) return null

  const units = row.lines.length > 0 ? await readOrderLineUnits(client, row.orderId) : new Map()
  const decided = row.decidedAt !== null
  const facts = caseWorkFacts(row)

  const partIds = [...new Set(row.lines.flatMap((line) => (line.componentProductId ? [line.componentProductId] : [])))]
  const parts = new Map((partIds.length === 0 ? [] : await client.product.findMany({ where: { id: { in: partIds } }, select: { id: true, sku: true, name: true } })).map((part) => [part.id, part]))
  const warehouseIds = [...new Set(row.lines.flatMap((line) => line.receipts.map((receipt) => receipt.destination)).filter((id) => id !== 'SCRAP'))]
  const warehouses = new Map((warehouseIds.length === 0 ? [] : await client.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, code: true } })).map((warehouse) => [warehouse.id, warehouse.code]))
  const actorIds = [...new Set(row.events.flatMap((event) => (event.actorId ? [event.actorId] : [])))]
  const actors = new Map((actorIds.length === 0 ? [] : await client.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })).map((user) => [user.id, user.name]))

  // A rejected case still shows what was asked, and what that came to.
  const counted = row.lines.map((line) => lineUnitsThatCount(line, line.salesOrderLine.qty, decided && row.rejectedAt === null))
  const { shares } = lineDiscountShares(row.order, currencyMinorUnits(row.order.currency))
  const money = returnCaseMoney(
    row.lines.map((line, index) => ({ units: counted[index]!, agreedNet: line.agreedNet, isPart: line.componentProductId !== null, orderLine: line.salesOrderLine, discountShare: shares.get(line.salesOrderLineId) })),
    row.amounts.map((amount) => ({ kind: amount.kind, agreedNet: amount.agreedNet, feeLine: amount.salesOrderLine })),
    { ...row.order, linesTaxForeign: row.order.lines.reduce((sum, line) => sum.add(toDecimal(line.taxForeign)), toDecimal(0)) },
  )

  const items = row.lines.map((line, index) => {
    const unit = units.get(line.salesOrderLineId)
    const part = line.componentProductId ? parts.get(line.componentProductId) : undefined
    const booked = new Map<string, number>()
    for (const receipt of line.receipts) {
      const to = receipt.destination === 'SCRAP' ? 'scrap' : warehouses.get(receipt.destination) ?? 'a warehouse'
      booked.set(to, (booked.get(to) ?? 0) + Number(receipt.qty))
    }
    return {
      caseLineId: line.id,
      sku: part?.sku ?? line.salesOrderLine.sku,
      description: part?.name ?? line.salesOrderLine.description,
      isPart: Boolean(line.componentProductId),
      ordered: toDecimal(line.salesOrderLine.qty).toNumber(),
      sent: unit ? unit.shipped.toNumber() : 0,
      unreadable: unit?.unreadable ?? false,
      asked: Number(line.requestedQty),
      approved: line.approvedQty === null ? null : Number(line.approvedQty),
      wanted: line.requestedRoute,
      route: line.route,
      reason: line.reason?.name ?? null,
      arrived: Number(line.receivedQty) + Number(line.scrappedQty),
      notArrived: Number(line.notArrivedQty),
      booked: [...booked].map(([to, qty]) => `${qty} to ${to}`).join(', '),
      amount: money.lines[index]!.toFixed(2),
    }
  })

  const approval: ApprovalOption[] = decided || row.rejectedAt || row.withdrawnAt ? [] : await readApprovalOptions(client, row, units)

  const texts = {} as Record<ReturnStateLanguage, CustomerText>
  for (const language of RETURN_STATE_LANGUAGES) {
    const view = (await customerReturnCases([row.orderId], language, client)).find((entry) => entry.number === row.number)
    const states = view?.states ?? []
    const instructions = states.filter((state) => INSTRUCTION_STATES.has(state.code) && state.text).map((state) => state.text!)
    texts[language] = {
      texts: states.flatMap((state) => {
        if (!state.text) return []
        const about = state.items.map((item) => `${Number(item.qty)} x ${item.sku ?? item.description}`).join(', ')
        return [about && states.length > 1 ? `${about}: ${state.text}` : state.text]
      }),
      instructions: instructions.length > 0 ? [...new Set(instructions)].join('\n') : null,
    }
  }

  const feeLines = row.order.lines.filter((line) => line.externalFeeItemId !== null || line.wclcFeeKind !== null)

  const grossOfRefund = await readRefundGrossFromLines(client, row.refunds.map((refund) => refund.id))
  const payments = row.refunds.map((refund) => ({ refund, payment: readRefundPayment(refund, row.order, grossOfRefund.get(refund.id)) }))
  const splits = new Map<string, RefundMoneySplit | null>()
  for (const { refund, payment } of payments) {
    const owed = grossOfRefund.get(refund.id)
    if (payment.paid || refund.storeCreditRefund || !owed) continue
    splits.set(refund.id, splitRefund(await readOrderStoreCredit(client, row.orderId, refund.id), owed))
  }
  const shown = caseAmountShown(row.stage === 'CLOSED', money.total, payments.map(({ payment }) => payment.paidGrossForeign))

  // What is still to be stopped and what a refund could still be asked for, from the same facts as the stage.
  const factsRow = await client.returnCase.findUniqueOrThrow({ where: { id: row.id }, select: RETURN_CASE_FACTS_SELECT })
  const stageFacts = await readStageFacts(client, factsRow, await neverShippingLineIds(client, factsLineIds([factsRow])))
  const active = stageFacts.decided && !stageFacts.rejected && !stageFacts.withdrawn
  const factOfLine = new Map(factsRow.lines.map((line, index) => [line.id, stageFacts.lines[index]!]))
  const toStop = !active ? [] : items.flatMap((item) => {
    const fact = factOfLine.get(item.caseLineId)!
    const units = unstoppedQty(fact)
    if (!units.gt(0)) return []
    return [{ caseLineId: item.caseLineId, sku: item.sku, description: item.description, units: units.toNumber(), of: fact.approvedQty.toNumber() }]
  })
  const unpaid = [...factOfLine.values()].filter((fact) => !fact.nothingToPay
    && fact.approvedQty.sub(fact.refundedQty).sub(fact.route === 'RETURN' ? fact.notArrivedQty : 0).gt(0)
    && (fact.unitsLeft === undefined || fact.route !== 'RETURN' || fact.moneyLeft !== false))
  // IMS cannot refund a cancelled order (case-refund.ts).
  const refundable = active && !stageFacts.replaced && row.order.status !== 'CANCELLED' && (unpaid.length > 0 || stageFacts.amountsOutstanding)
  /** Some returned units have not arrived and are not paid for: they can be paid before they do. */
  const goodsAwaited = unpaid.some((fact) => fact.route === 'RETURN' && fact.approvedQty.sub(fact.receivedQty).sub(fact.scrappedQty).sub(fact.notArrivedQty).gt(0))

  const stopBlocksRefund = toStop.length > 0 && onlyAStopBlocksRefund(stageFacts)

  const digits = currencyMinorUnits(row.order.currency)
  const shopPayments = await readCaseShopPayments(client, row.orderId, row.id)
  const restsOwed = (await readOwedCaseRests(client as never, row.id)).map((intent): { wcRefundId?: number; ref?: string; amount: string } => ({
    ...(intent.wcRefundId === undefined ? { ref: intent.ref! } : { wcRefundId: intent.wcRefundId }),
    // What the second request will ask for, without VAT: its rows less the order discount they reverse.
    amount: intent.lines.reduce((sum, line) => sum.add(toDecimal(line.totalForeign)), toDecimal(0))
      .sub((intent.discount ?? []).reduce((sum, part) => sum.add(toDecimal(part.foreign)), toDecimal(0))).toFixed(digits),
  }))
  const today = businessDateYmd(context.now)

  return {
    id: row.id,
    number: row.number,
    kind: row.kind,
    source: row.source,
    stage: row.stage,
    outcome: row.outcome,
    nextStep: returnCaseNextStep({
      ...facts, shopQuestion: shopPayments.some((payment) => !payment.storeCredit), cancelCloses: (await readCasesAwaitingCancel(client, [row.id])).has(row.id),
      shopRefund: shopRefundOf(row.events),
    }),
    lateReasons: returnCaseLateReasons(facts, context.cutoffs, context.limits),
    receivedAt: row.receivedAt,
    decidedAt: row.decidedAt,
    refundDueAt: row.refundDueAt,
    windowState: row.windowState,
    decided,
    rejected: row.rejectedAt !== null,
    withdrawn: row.withdrawnAt !== null,
    replaced: row.replacementOrderId !== null,
    goodsMoved: row.lines.some((line) => Number(line.receivedQty) + Number(line.scrappedQty) + Number(line.notArrivedQty) > 0),
    order: {
      id: row.order.id,
      number: row.order.externalOrderNumber ?? row.order.orderNumber ?? row.order.id,
      customerId: row.order.customerId,
      customerName: row.order.customerName,
      currency: row.order.currency,
      erased: row.order.erasedAt !== null,
      fromShop: row.order.shoppingLinks.length > 0,
    },
    items,
    amounts: row.amounts.map((amount, index) => ({
      kind: amount.kind,
      salesOrderLineId: amount.salesOrderLineId,
      agreedNet: toDecimal(amount.agreedNet).toFixed(2),
      note: amount.note,
      feeName: amount.salesOrderLine?.description ?? null,
      amount: money.amounts[index]?.toFixed(2) ?? '0.00',
    })),
    total: money.total.toFixed(2),
    shown: { kind: shown.kind, amount: shown.amount?.toFixed(2) ?? null },
    feeLines: feeLines.map((line) => ({ id: line.id, description: line.description })),
    approval,
    staffNote: row.staffNote,
    customerNote: row.customerNote,
    customerText: texts,
    toStop,
    refundable,
    goodsAwaited,
    unstoppedUnits: toStop.reduce((sum, line) => sum + line.units, 0),
    stopBlocksRefund,
    today,
    shopPayments,
    restsOwed,
    /** The webshop makes this case's refund; the page offers it to a person only as "without the shop's steps". */
    shopMakesRefund: shopMakesRefund(row.events),
    shopRefundWithdrawn: shopRefundOf(row.events) === 'withdrawn',
    refunds: payments.map(({ refund, payment }) => {
      const gross = payment.paid ? payment.paidGrossForeign : grossOfRefund.get(refund.id) ?? null
      const split = splits.get(refund.id)
      return {
        /** What of an unpaid refund goes back as money and what as store credit; null where all of it is money. */
        split: split ? { money: split.money.toFixed(digits), storeCredit: split.storeCredit.toFixed(digits) } : null,
        id: refund.id,
        creditNoteNumber: refund.creditNoteNumber,
        paid: payment.paid,
        paidAt: payment.paidAt,
        amount: gross?.toFixed(digits) ?? null,
        net: toDecimal(refund.totalForeign).toFixed(digits),
        storeCredit: refund.storeCreditRefund,
        requestedAt: refund.createdAt,
        /** The earliest day a payment can be recorded on. */
        requestedDay: businessDateYmd(refund.refundedAt),
        reference: refund.settlementReference,
        /** From when an unpaid request counts as late (next-step.ts). */
        lateAfter: new Date(Math.min(refund.createdAt.getTime() + context.limits.unpaidDays * 86_400_000, row.refundDueAt?.getTime() ?? Infinity)),
        /** Unpaid and past the refund due date or the limit for a request (the list's own rules). */
        late: !payment.paid && (refund.createdAt < context.cutoffs.unpaidBefore || (row.refundDueAt !== null && row.refundDueAt < context.cutoffs.refundDueBefore)),
      }
    }),
    events: row.events.map((event) => ({
      id: event.id,
      at: event.at,
      code: event.code,
      actor: event.actorId ? actors.get(event.actorId) ?? null : null,
      source: event.source,
      toStage: event.toStage,
    })),
  }
}
