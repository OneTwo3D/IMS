import type { db as appDb } from '@/lib/db'
import { getAccountingSettings, type AccountingSettings } from '@/lib/accounting'
import { businessDateYmd } from '@/lib/business-date'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { addMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { mintRequiredDocumentNumber } from '@/lib/domain/numbering/mint'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'
import {
  REFUND_ORDER_STAMP_SELECT, REFUND_SETTLEMENT_ROUTES, heldUnearnedReversalKey, markRefundSettledTx, orderStampsToRestore, parseRefundHeldEntries, refundHeldEntries,
  type RefundSettlementRoute,
} from '@/lib/domain/sales/refund-held-entries'
import { parseRefundAccountingRetrySyncs, refundAccountingSyncsJson, type RefundAccountingSyncRequest } from '@/lib/domain/sales/refund-service'
import { openUnearnedBalance } from '@/lib/domain/sales/refund-unearned-hold'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { restageReturnCase, restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { reviseShopRefundTask } from '@/lib/domain/sales/shop-refund-tasks'

export type SettleRefundResult =
  | {
    ok: true
    /** TRUE when the refund was already settled: nothing was changed. */
    alreadySettled: boolean
    /** Set when the payment is recorded but the entries are not all queued yet: the refund then needs "Retry Accounting", as any refund does. */
    accountingError?: string
  }
  | { ok: false; error: string }

/** Written on the refund in the same commit that records the payment, and cleared by the hand-off that follows: what a crash in between leaves behind. */
export const REFUND_SETTLED_NOT_QUEUED_WARNING = 'The payment of this refund is recorded, but its credit note and entries are not queued yet. Use "Retry Accounting".'

/** A refusal that takes back what the transaction has written: returned instead of thrown, a half-made correction would be committed. */
class SettlementRefused extends Error {}

const round = (value: Decimal, places: number) => value.toDecimalPlaces(places, 4)

/**
 * THE MONEY OF A WAITING REFUND HAS BEEN PAID BACK. Records it (once) and queues the two held entries together, the credit note and DR Unearned
 * Revenue / CR Sales, dated on `day`. The credit note gets its number here.
 *
 * `paidNetForeign` is what was paid back, in the order's currency and WITHOUT VAT, the basis of the refund's own `totalForeign`. A figure that differs
 * from it corrects the refund's money before anything is posted (the cancelled units stay as they are). `day` is the day of payment (YYYY-MM-DD).
 * A second or parallel call changes nothing. A payment route calls this; no person's permission is checked here.
 */
export async function settleRefund(
  refundId: string,
  how: RefundSettlementRoute,
  paidNetForeign: number,
  day: string,
  client: typeof appDb | null = null,
  /** What a person entered when paying by hand: the bank or payment reference (order data, erased with the order) and who entered it. */
  entered: { reference?: string | null; actorId?: string | null } = {},
): Promise<SettleRefundResult> {
  if (!REFUND_SETTLEMENT_ROUTES.includes(how)) return { ok: false, error: 'Unknown payment route' }
  if (!Number.isFinite(paidNetForeign) || paidNetForeign <= 0) return { ok: false, error: 'The amount paid must be more than 0' }
  const at = new Date(`${day}T12:00:00.000Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) return { ok: false, error: 'The day of payment must be a date (YYYY-MM-DD)' }
  if (day > businessDateYmd(new Date())) return { ok: false, error: 'The day of payment cannot be in the future' }

  const db = client ?? (await import('@/lib/db')).db
  const settings = await getAccountingSettings()
  const { getNumberingFormats } = await import('@/app/actions/company')
  const numbering = await getNumberingFormats({ internalBypassToken: INTERNAL_ACTION_BYPASS })

  const recorded = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    const owner = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { orderId: true } })
    if (!owner) return { ok: false as const, error: 'Refund not found' }
    await lockSalesOrder(tx, owner.orderId)
    const refund = await tx.salesOrderRefund.findUnique({
      where: { id: refundId },
      select: {
        id: true, orderId: true, deletedAt: true, paymentState: true, heldEntries: true, totalForeign: true, totalBase: true,
        accountingRetryRequired: true, accountingWarning: true, returnCaseId: true, schemeTreatedAt: true, unearnedReversedAmount: true, unearnedReversalParkedAmount: true,
        lines: { select: { id: true, qty: true, unitPriceForeign: true, unitPriceBase: true, totalForeign: true, totalBase: true, chargedTaxForeign: true } },
      },
    })
    if (!refund) return { ok: false as const, error: 'Refund not found' }
    if (refund.paymentState === REFUND_PAYMENT_SETTLED) {
      // Stopped between recording the payment and queueing its entries: the repeated call finishes the job.
      return { ok: true as const, alreadySettled: true, unfinished: refund.accountingRetryRequired && refund.accountingWarning === REFUND_SETTLED_NOT_QUEUED_WARNING }
    }
    if (refund.deletedAt) return { ok: false as const, error: 'This refund has been deleted' }
    if (refund.paymentState !== REFUND_PAYMENT_WAITING) return { ok: false as const, error: 'This refund is not waiting for a payment' }
    // What could be sent at the request (the allocated stock) is finished first: one outstanding hand-off at a time.
    if (refund.accountingRetryRequired) return { ok: false as const, error: 'This refund\'s stock entry is still to be queued. Use "Retry Accounting", then record the payment.' }
    const held = parseRefundHeldEntries(refund.heldEntries)
    if (!held) return { ok: false as const, error: 'The entries this refund holds cannot be read' }

    let syncs: RefundAccountingSyncRequest[] = parseRefundAccountingRetrySyncs(held.unearned as never)
    let asked = held.asked
    let unearnedReversedAmount: number | null = null
    const askedForeign = toDecimal(refund.totalForeign)
    const paid = round(toDecimal(paidNetForeign), 4)
    if (paid.minus(askedForeign).abs().gte('0.005')) {
      const corrected = await correctWaitingRefundAmount(tx, { refund, held: syncs, paid, settings, day })
      if (!corrected.ok) throw new SettlementRefused(corrected.error)
      syncs = corrected.syncs
      unearnedReversedAmount = corrected.unearnedReversedAmount
      asked = { totalForeign: refund.totalForeign.toString(), totalBase: refund.totalBase.toString() }
    }
    syncs = syncs.map((sync) => ({ ...sync, payload: { ...sync.payload, date: day } }))

    const creditNoteNumber = await mintRequiredDocumentNumber(tx, 'credit_note', { fallbackPrefix: numbering.cn_prefix })
    await markRefundSettledTx(tx, {
      refundId,
      how,
      at,
      data: {
        creditNoteNumber,
        heldEntries: refundHeldEntries({ unearned: syncs, stampsBefore: held.stampsBefore, asked }),
        ...(unearnedReversedAmount !== null ? { unearnedReversedAmount } : {}),
        // From here this refund owes its accounting like any other: durable first, queued next, retried if that fails.
        accountingRetryRequired: true,
        accountingRetrySyncs: refundAccountingSyncsJson(syncs),
        accountingWarning: REFUND_SETTLED_NOT_QUEUED_WARNING,
        ...(entered.reference?.trim() ? { settlementReference: await referenceToKeep(tx, refund.orderId, entered.reference) } : {}),
      },
    })
    if (how === 'BY_HAND') {
      const owner = await tx.salesOrder.findUniqueOrThrow({ where: { id: refund.orderId }, select: { accountingInvoiceId: true } })
      await reviseShopRefundTask(tx, { refundId, postedCodes: await readPostedInvoiceTaxCodes(tx as never, refund.orderId, owner.accountingInvoiceId), paidByHandOn: day })
    }
    if (refund.returnCaseId) {
      await restageReturnCase(tx, refund.returnCaseId, { code: 'refund_paid', now: new Date(), actorId: entered.actorId ?? null, data: { refundId, how, day, amountForeign: paid.toNumber() } })
    }
    // A payment of less than was asked leaves money over: another case of the order that closed for want of it opens again.
    await restageReturnCasesOfOrder(tx, refund.orderId, { code: 'order_refunded', now: new Date(), actorId: entered.actorId ?? null, data: { refundId } }, { onlyIfChanged: true })
    return { ok: true as const, alreadySettled: false }
  }, { maxWait: 30_000, timeout: 60_000 }).catch((error: unknown) => {
    if (error instanceof SettlementRefused) return { ok: false as const, error: error.message }
    throw error
  })

  if (!recorded.ok || (recorded.alreadySettled && !recorded.unfinished)) {
    return recorded.ok ? { ok: true, alreadySettled: recorded.alreadySettled } : recorded
  }
  // The present retry: it checks the VAT against the tax table as it is now, queues both entries in one transaction and discharges the obligation.
  const { retryRefundAccounting } = await import('@/app/actions/sales')
  const queued = await retryRefundAccounting(refundId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  const done = { ok: true as const, alreadySettled: recorded.alreadySettled }
  return queued.success || queued.skipped ? done : { ...done, accountingError: queued.error }
}

async function referenceToKeep(tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0], orderId: string, reference: string): Promise<string | null> {
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { erasedAt: true } })
  return order.erasedAt ? null : reference.trim().slice(0, 200)
}

type WaitingRefundMoney = {
  id: string
  orderId: string
  totalForeign: Decimal
  totalBase: Decimal
  schemeTreatedAt: Date | null
  unearnedReversedAmount: Decimal | null
  unearnedReversalParkedAmount: Decimal | null
  lines: Array<{ id: string; qty: Decimal; unitPriceForeign: Decimal; unitPriceBase: Decimal; totalForeign: Decimal; totalBase: Decimal; chargedTaxForeign: Decimal | null }>
}

/**
 * A DIFFERENT AMOUNT WAS PAID. Nothing of this refund's money is in the accounts yet, so it is corrected where it stands: every line in proportion,
 * the unearned revenue worked out again by the refund service's rule (goods still to ship: as much as is paid; nothing left: all that is open),
 * and the order's refund state with it. Runs under the order lock.
 */
async function correctWaitingRefundAmount(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  input: { refund: WaitingRefundMoney; held: RefundAccountingSyncRequest[]; paid: Decimal; settings: AccountingSettings; day: string },
): Promise<{ ok: true; syncs: RefundAccountingSyncRequest[]; unearnedReversedAmount: number | null } | { ok: false; error: string }> {
  const { refund, paid, settings } = input
  if (refund.schemeTreatedAt) return { ok: false, error: 'This refund is under the EU one-stop-shop scheme, whose VAT was fixed for the amount asked. A different amount cannot be recorded on it.' }
  const askedForeign = toDecimal(refund.totalForeign)
  if (askedForeign.lte(0) || refund.lines.length === 0) return { ok: false, error: 'This refund has no amount to correct' }
  const factor = paid.div(askedForeign)
  const newTotalBase = round(toDecimal(refund.totalBase).mul(factor), 4)

  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: refund.orderId },
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, totalBase: true, taxBase: true, refundStatus: true, unearnedRevenueAmount: true,
      accountingInvoiceId: true, shippingForeign: true, lines: { select: { id: true, totalForeign: true } },
      ...REFUND_ORDER_STAMP_SELECT,
    },
  })
  const others = await tx.salesOrderRefund.findMany({
    where: { orderId: refund.orderId, id: { not: refund.id }, deletedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { totalBase: true, totalsBasis: true, heldEntries: true },
  })
  const limits = refundLimits(order, others)
  if (limits.wouldExceed(newTotalBase.toNumber())) return { ok: false, error: 'The amount paid would take the refunds past the order total' }
  const isFull = limits.wouldBeFull(newTotalBase.toNumber())
  if (factor.gt(1) && await paysMoreThanATarget(tx, refund, order, factor)) {
    return { ok: false, error: 'The amount paid is more than is left to refund on one of the lines or on shipping. Refund the difference separately.' }
  }

  // Lines in proportion, so the VAT mix stays what it was; the rounding remainder goes on the largest line.
  const largest = [...refund.lines].sort((a, b) => toDecimal(b.totalForeign).abs().comparedTo(toDecimal(a.totalForeign).abs()))[0]!
  const scaled = refund.lines.map((line) => ({ line, foreign: round(toDecimal(line.totalForeign).mul(factor), 4), base: round(toDecimal(line.totalBase).mul(factor), 4) }))
  const restForeign = paid.minus(scaled.reduce((sum, row) => addMoney(sum, row.foreign), toDecimal(0)))
  const restBase = newTotalBase.minus(scaled.reduce((sum, row) => addMoney(sum, row.base), toDecimal(0)))
  for (const row of scaled) {
    const foreign = row.line.id === largest.id ? row.foreign.plus(restForeign) : row.foreign
    const base = row.line.id === largest.id ? row.base.plus(restBase) : row.base
    const qty = toDecimal(row.line.qty)
    await tx.salesOrderRefundLine.update({
      where: { id: row.line.id },
      data: {
        totalForeign: foreign,
        totalBase: base,
        unitPriceForeign: qty.gt(0) ? round(foreign.div(qty), 6) : round(toDecimal(row.line.unitPriceForeign).mul(factor), 6),
        unitPriceBase: qty.gt(0) ? round(base.div(qty), 6) : round(toDecimal(row.line.unitPriceBase).mul(factor), 6),
        ...(row.line.chargedTaxForeign != null ? { chargedTaxForeign: round(toDecimal(row.line.chargedTaxForeign).mul(factor), 4) } : {}),
      },
    })
  }
  await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { totalForeign: paid, totalBase: newTotalBase } })

  const current = input.held[0]
  const heldAmount = current ? unearnedDebit(current) : toDecimal(0)
  let send = toDecimal(0)
  if (refund.unearnedReversalParkedAmount != null) {
    // The revenue entry is parked until another journal is confirmed, and that confirmation waits for this payment: the parked figure is re-sized
    // here (nothing was sent), and the release caps it at what is open then.
    const parked = !isFull && await anythingStillToShip(tx, order.id)
      ? toDecimal(refund.unearnedReversalParkedAmount).plus(newTotalBase.minus(toDecimal(refund.totalBase)))
      : toDecimal(order.unearnedRevenueAmount ?? 0)
    await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { unearnedReversalParkedAmount: round(parked.lt(0) ? toDecimal(0) : parked, 2) } })
  } else if (toDecimal(order.unearnedRevenueAmount ?? 0).gt(0)) {
    const balance = await openUnearnedBalance(tx, order.id, refund.id, settings)
    if (balance.kind !== 'ok') return { ok: false, error: `How much unearned revenue the amount paid takes cannot be worked out: ${balance.reason}` }
    const open = toDecimal(balance.open)
    const wanted = !isFull && await anythingStillToShip(tx, order.id)
      ? heldAmount.plus(newTotalBase.minus(toDecimal(refund.totalBase)))
      : open
    send = round(wanted.gt(open) ? open : wanted.lt(0) ? toDecimal(0) : wanted, 2)
  }

  // The order's refund state follows the amount.
  if (isFull && order.refundStatus !== 'FULL') await tx.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'FULL' } })
  if (!isFull && order.refundStatus === 'FULL') {
    // A full refund cleared the order's marks; put back what a waiting refund of this order saw before it. Without them the next nightly batch
    // defers revenue again and the rest never leaves Unearned Revenue.
    const own = await tx.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.id }, select: { heldEntries: true } })
    const marks = [own, ...others].flatMap((row) => parseRefundHeldEntries(row.heldEntries)?.stampsBefore ?? [])
    await tx.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'PARTIAL', ...orderStampsToRestore(order, marks) } })
  }

  let syncs: RefundAccountingSyncRequest[] = []
  if (send.gt(0)) {
    const amount = send.toNumber()
    const orderRef = getSalesOrderReference(order)
    const template: RefundAccountingSyncRequest = current ?? {
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: refund.id,
      idempotencyKey: heldUnearnedReversalKey(refund.id),
      chartConnector: settings.connector,
      payload: {
        reference: `Unearned reversal: ${orderRef}`,
        narration: `Unearned revenue reversal - refund on order ${orderRef}`,
        lines: [
          { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${orderRef}`, debit: 0 },
          { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${orderRef}`, credit: 0 },
        ],
      },
    }
    const lines = (template.payload.lines as Array<{ debit?: number; credit?: number }>).map((line) => (
      line.debit !== undefined ? { ...line, debit: amount } : { ...line, credit: amount }
    ))
    syncs = [{ ...template, payload: { ...template.payload, lines } }]
  }
  await reviseShopRefundTask(tx, { refundId: refund.id, postedCodes: await readPostedInvoiceTaxCodes(tx as never, order.id, order.accountingInvoiceId) })
  return { ok: true, syncs, unearnedReversedAmount: refund.unearnedReversedAmount != null || send.gt(0) ? send.toNumber() : null }
}

/** Would paying `factor` times what was asked give back more of an order line, or of the shipping, than the order sold? */
async function paysMoreThanATarget(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  refund: WaitingRefundMoney,
  order: { shippingForeign: Decimal | null; lines: Array<{ id: string; totalForeign: Decimal }> },
  factor: Decimal,
): Promise<boolean> {
  const rows = await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId: refund.orderId, deletedAt: null } },
    select: { refundId: true, salesOrderLineId: true, lineKind: true, totalForeign: true },
  })
  const taken = new Map<string, Decimal>()
  const mine = new Set<string>()
  for (const row of rows) {
    const target = row.lineKind === 'shipping' ? 'shipping' : row.lineKind === 'discount' ? null : row.salesOrderLineId
    if (!target) continue
    const own = row.refundId === refund.id
    if (own) mine.add(target)
    taken.set(target, addMoney(taken.get(target) ?? 0, own ? toDecimal(row.totalForeign).mul(factor) : row.totalForeign))
  }
  const sold = new Map<string, Decimal>([['shipping', toDecimal(order.shippingForeign ?? 0)], ...order.lines.map((line) => [line.id, toDecimal(line.totalForeign)] as [string, Decimal])])
  return [...mine].some((target) => taken.get(target)!.gt((sold.get(target) ?? toDecimal(0)).plus('0.005')))
}

function unearnedDebit(sync: RefundAccountingSyncRequest): Decimal {
  const lines = Array.isArray(sync.payload.lines) ? sync.payload.lines as Array<{ debit?: number }> : []
  return lines.reduce((sum, line) => addMoney(sum, line.debit ?? 0), toDecimal(0))
}

/**
 * Whether a unit of the order that ships is still neither shipped nor refunded. An order with nothing that ships counts as open until the
 * nightly batch has recorded its release (`releaseOnly`): that takes the deferred rest once, so a later difference would stay deferred.
 */
async function anythingStillToShip(tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0], orderId: string): Promise<boolean> {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      lines: { select: { id: true, productId: true, qty: true, fulfillmentRequirements: true } },
      shipments: { where: { status: 'SHIPPED' }, select: { lines: { select: { lineId: true, productId: true, qty: true } } } },
      refunds: { where: { deletedAt: null }, select: { lines: { select: { salesOrderLineId: true, qty: true } } } },
    },
  })
  const graph = await loadFulfillmentProductGraph(tx, order.lines.flatMap((line) => (line.productId ? [line.productId] : [])))
  const shippable = order.lines.filter((line) => !!line.productId && graph.get(line.productId)?.type !== 'NON_INVENTORY')
  if (shippable.length === 0) return (await tx.shipment.count({ where: { orderId, status: 'SHIPPED', releaseOnly: true } })) === 0
  const requirements = new Map(shippable.map((line) => [line.id, lineFulfillmentRequirements({ ...line, productId: line.productId!, qty: Number(line.qty) } as never, graph)
    .map((requirement) => ({ productId: requirement.productId, factor: requirement.factor.toNumber() }))]))
  const shipped = calculateCoverageByLine(requirements, order.shipments.flatMap((shipment) => shipment.lines.map((line) => ({ lineId: line.lineId, productId: line.productId, qty: Number(line.qty) }))))
  const refunded = new Map<string, number>()
  for (const refund of order.refunds) {
    for (const line of refund.lines) {
      if (line.salesOrderLineId) refunded.set(line.salesOrderLineId, (refunded.get(line.salesOrderLineId) ?? 0) + Number(line.qty))
    }
  }
  return shippable.some((line) => Number(line.qty) - Math.min(Number(line.qty), shipped.get(line.id) ?? 0) - (refunded.get(line.id) ?? 0) > 0.0000001)
}
