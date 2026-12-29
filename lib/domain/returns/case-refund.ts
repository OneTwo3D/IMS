/**
 * REQUESTING A REFUND FROM A RETURN CASE. The refund is an ordinary IMS refund that waits for its payment
 * (refund-payment-hold.ts), written by `createRefund`: nothing here writes stock or accounting rows of its own.
 *
 * A row of the refund carries a QUANTITY only for units that are cancelled (not sent). Everything else is money with
 * quantity 0: returned units (the case line records how many are paid for), shipping, fees and goodwill.
 *
 * Amounts are the refund service's own rule (what is left of the order line, the order discount taken off), never the
 * case list's estimate; a person may lower or raise a row up to what is left of its target. The caller has checked
 * `sales.refund`.
 */
import { createHash } from 'node:crypto'

import type { Prisma, ReturnCaseAmountKind } from '@/app/generated/prisma/client'
import { getAccountingSettings } from '@/lib/accounting'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { CANCEL_WITH_REFUND_EVENT, REFUND_WITHOUT_SHOP_STEPS_EVENT, SHOP_MAKES_REFUND, shopMakesRefund } from '@/lib/domain/returns/shop-steps'
import { deadCaseLineIds, readOrderLineUnits } from '@/lib/domain/returns/availability'
import { coverRows, orderRoom } from '@/lib/domain/returns/case-cover'
import type { CaseRefundStep, StoreCreditStep } from '@/lib/domain/returns/case-refund-steps'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { overpaidWithVat, readProposalGross } from '@/lib/domain/returns/proposal-gross'
import { autoConfirmStoppedInTx } from '@/lib/domain/returns/return-stop'
import { factsLineIds, neverShippingLineIds, payableQty, restageReturnCase, stageFactsOf, RETURN_CASE_FACTS_SELECT } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { giftCardDiscountRefusal } from '@/lib/domain/sales/gift-card-refund-rules'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { euVatSchemeSnapshotOn } from '@/lib/domain/sales/refund-writer-inputs'
import { refundLimitsOfOrder } from '@/lib/domain/sales/refund-limits'
import { countedStoreCredit, netRoundingShortfall, orderRefundTotals, uncountedStoreCreditReason } from '@/lib/domain/sales/refund-remaining'
import { manualRefundStatusRefusal } from '@/lib/domain/sales/refund-status-rule'
import { orderDiscountReversalParts, type RefundRequestLine, type ReturnCaseRefundRequest } from '@/lib/domain/sales/refund-service'

type Tx = Prisma.TransactionClient

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const

export type CaseRefundRow = {
  /** `line:<case line id>` or `amount:<amount id>` (`amount:<id>:<order line id>` for goodwill spread over lines). */
  key: string
  kind: 'cancel' | 'return' | 'shipping' | 'fee' | 'goodwill'
  caseLineId: string | null
  amountId: string | null
  salesOrderLineId: string | null
  productId: string | null
  description: string
  /** Units the refund records: cancelled units only. */
  qty: number
  /** Returned units this money pays for. */
  paidForQty: number
  /** Order currency, excluding VAT. Before the order discount for an item row without an agreed amount. */
  amountForeign: number
  amountBase: number
  /** The most a person may put on this row. */
  maxForeign: number
  discountable: boolean
}

export type CaseRefundOptions = {
  /** Row keys to leave out of this refund. */
  leaveOut?: readonly string[]
  /** Amounts a person changed, by row key, order currency excluding VAT. */
  amounts?: Readonly<Record<string, number>>
  /** Pay for returned units before they are booked in; the reason is required. */
  payBeforeGoods?: { reason: string } | null
}

export type CaseRefundProposal = {
  orderId: string
  currency: string
  rows: CaseRefundRow[]
  /** The order discount taken off, order currency. */
  discountForeign: number
  /** The same per tax rate, for working out the VAT (proposal-gross.ts) and, where it was moved, what the request books. */
  discountParts: OrderDiscountPart[]
  /** Set where the discount reversed is not the rows' plain share of it: the request then reverses exactly `discountParts`. */
  discountMoved?: boolean
  /** Set where an item pays less than its price because part of the money was already paid back or claimed. */
  reduced?: true
  /** The same for goodwill, which is never paid out of what was paid for shipping. */
  goodwillReduced?: true
  totalForeign: number
  totalBase: number
  /** Why this refund cannot be requested as it stands. The rows are there so a person can change them. */
  warning?: string
}

const round = (value: number, places: number): number => Math.round((value + Number.EPSILON * Math.sign(value)) * 10 ** places) / 10 ** places
const number = (value: unknown): number => toDecimal((value ?? 0) as never).toNumber()
import { lineDiscountShares, spreadWithin, takenOfLines } from '@/lib/domain/returns/case-refund-money'
import { claimedByOtherCases, claimedByOwnCase } from '@/lib/domain/returns/outside-refunds'
import { PAID_UNITS_SELECT, paidUnitsOf } from '@/lib/domain/returns/case-paid-units'

/**
 * The share of `total` that the units after the first `before` have: rounded up to them less rounded up to the ones before, so
 * the units of a line add up to it whatever was deducted on an earlier payment.
 */
function shareOf(total: number, before: number, units: number, of: number, places: number): number {
  if (!(units > 0) || !(of > 0)) return 0
  const upTo = (count: number) => (count >= of ? total : round((total * count) / of, places))
  return round(upTo(before + units) - upTo(before), 4)
}

function refuse(message: string): never {
  throw new ReturnCaseError('refund_refused', message)
}

type OrderDiscountPart = Extract<Awaited<ReturnType<typeof orderDiscountReversalParts>>, { parts: unknown }>['parts'][number]

const UNKNOWN_CHOICE = 'This refund form is out of date. Close it and open it again.'
const OTHER_CASE_NOT_STOPPED = 'This would refund the whole order while units of another return case are still to be confirmed as stopped. Confirm the stop in that case, or lower the amount.'
const WHOLE_ORDER_WITH_GOODS = 'This would refund the whole order while goods are still to be sent. Lower the amount, mark the remaining units as not to be sent in a case, or request this refund after they have been sent.'

/** The refund a case can request now. Reads only; refuses with a plain sentence. */
export async function proposeCaseRefund(client: Tx, caseId: string, options: CaseRefundOptions = {}): Promise<CaseRefundProposal> {
  const found = await client.returnCase.findUnique({ where: { id: caseId }, select: RETURN_CASE_FACTS_SELECT })
  if (!found) throw new ReturnCaseError('case_not_found', 'return case not found')
  if (!found.decidedAt || found.rejectedAt || found.withdrawnAt) refuse('Only an approved case can request a refund.')
  if (found.replacementOrderId) refuse('This case was closed with a replacement: nothing more is payable.')
  if (found.openQuestion) refuse('This case has a question a person must answer first.')
  if (options.payBeforeGoods && !options.payBeforeGoods.reason?.trim()) refuse('Say why the money goes back before the goods.')

  const order = await client.salesOrder.findUniqueOrThrow({
    where: { id: found.orderId },
    select: {
      status: true, returnHoldAt: true, invoiceNumber: true, paidAt: true, currency: true, fxRateToBase: true, storeCreditForeign: true, storeCreditAssessment: true, totalForeign: true, taxForeign: true, totalBase: true, taxBase: true, shippingForeign: true, shippingBase: true, accountingInvoiceId: true,
      discountAmount: true, discountTaxSplit: true, discountRestatement: true, taxRatePercent: true, pricesIncludeVat: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { select: { id: true, productId: true, description: true, qty: true, taxRateId: true, totalForeign: true, totalBase: true, taxForeign: true } },
      refunds: { where: { deletedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { returnCaseId: true, totalForeign: true, totalBase: true, totalsBasis: true, returnCaseCover: true, lines: { select: { salesOrderLineId: true, lineKind: true, returnCaseLineId: true, discountTaxRateId: true, qty: true, totalForeign: true, totalBase: true, ...PAID_UNITS_SELECT, returnCaseLine: { select: { ...PAID_UNITS_SELECT.returnCaseLine.select, agreedNet: true } } } } } },
    },
  })
  // The refund writer refuses a cancelled order, from a case and from the order page alike.
  if (order.status === 'CANCELLED') refuse(withLedgerCheck('This order is cancelled, so IMS cannot make a refund for it. Pay the customer back and correct it in the accounting system by hand, then note it here.'))
  const fx = number(order.fxRateToBase) || 1
  const minorUnits = currencyMinorUnits(order.currency)
  // A share of a base figure is rounded as the base currency is: rounded as a yen order is, 0.21 GBP would be nothing.
  const baseMinorUnits = currencyMinorUnits(await resolveBaseCurrencyCode(client))
  const toBase = (foreign: number) => (fx === 1 ? foreign : round(foreign / fx, 4))
  const orderLines = new Map(order.lines.map((line) => [line.id, line]))
  const priorLines = order.refunds.flatMap((refund) => refund.lines)
  // What each case line has had back: its own refund rows, and the parts refunds made elsewhere covered.
  const coverParts = coverRows(order.refunds)
  // A part covering a case that has since been withdrawn or rejected is no case's: the unit counts as refunded outside a case.
  const attributed = [...priorLines.filter((row) => row.returnCaseLineId), ...coverParts]
  const dead = await deadCaseLineIds(client, attributed.map((row) => row.returnCaseLineId!))
  const caseRows = attributed.filter((row) => !dead.has(row.returnCaseLineId!))
  const neverShips = await neverShippingLineIds(client, order.lines.map((line) => line.id))

  /** What refunds have already taken of each order line: units (cancelled or paid for) and money. */
  const taken = new Map<string, { qty: number; foreign: number; base: number }>()
  const takenOf = (lineId: string) => {
    let entry = taken.get(lineId)
    if (!entry) taken.set(lineId, (entry = { qty: 0, foreign: 0, base: 0 }))
    return entry
  }
  for (const row of priorLines) {
    if (!row.salesOrderLineId || row.lineKind === 'shipping' || row.lineKind === 'discount') continue
    const entry = takenOf(row.salesOrderLineId)
    entry.qty += number(row.qty) > 0 ? number(row.qty) : paidUnitsOf(row)
    entry.foreign += number(row.totalForeign)
    entry.base += number(row.totalBase)
  }
  const leftOf = (lineId: string) => Math.max(0, round(number(orderLines.get(lineId)!.totalForeign) - takenOf(lineId).foreign, 4))
  const take = (lineId: string, qty: number, foreign: number, base: number) => {
    const entry = takenOf(lineId)
    entry.qty += qty
    entry.foreign += foreign
    entry.base += base
  }

  const sum = <T,>(list: readonly T[], of: (entry: T) => number) => round(list.reduce((total, entry) => total + of(entry), 0), 4)
  const { split, groupOfLine, shares } = lineDiscountShares(order, minorUnits, fx)
  const lines = new Map(order.lines.map((line) => [line.id, { total: number(line.totalForeign), qty: number(line.qty), share: shares.get(line.id) ?? 0, group: groupOfLine(line.id) }]))
  const had = takenOfLines({
    lines,
    refunds: order.refunds.map((refund) => refund.lines.map((row) => ({
      lineId: row.salesOrderLineId, kind: row.lineKind, units: number(row.qty) > 0 ? number(row.qty) : paidUnitsOf(row), foreign: number(row.totalForeign),
      discountGroup: split ? row.discountTaxRateId : '',
      discountable: !refund.returnCaseId || Boolean(row.returnCaseLineId && row.returnCaseLine?.agreedNet == null),
    }))),
  })
  /** What is left of the money paid for a line, and the part of a list amount of it that is money (the rest is its discount). */
  const paidLeft = (id: string) => { const line = lines.get(id)!; return line.total - line.share - had.get(id)!.list + had.get(id)!.discount }
  const moneyPart = (id: string) => { const line = lines.get(id)!; return line.total > 0 ? Math.max(0, 1 - line.share / line.total) : 1 }

  const rows: CaseRefundRow[] = []
  // What an own-price row is priced at where less is left of its line (case-refund-money.ts).
  const listPrices = new Map<string, number>()
  // The rows that take the last units of their line.
  const lastUnits = new Set<string>()
  const leftOut = new Set(options.leaveOut ?? [])
  /** The amount a person put on the row, within what is left; else the proposed one. */
  const amountFor = (key: string, proposed: number, max: number): number => {
    const stated = options.amounts?.[key]
    if (stated === undefined) return proposed
    if (!Number.isFinite(stated) || stated < 0) refuse('An amount must be a number of 0 or more.')
    // The page shows whole minor units: typing what it shows means the figure behind it, also where that has more decimals.
    const shown = (value: number) => Number(toDecimal(value).toFixed(minorUnits))
    if (stated !== proposed && stated === shown(proposed)) return proposed
    if (stated > max + 1e-9) {
      if (stated !== shown(max)) refuse(`Only ${toDecimal(max).toFixed(minorUnits)} is left to refund on one of these rows.`)
      return max
    }
    return round(stated, 4)
  }

  const facts = stageFactsOf(found, await neverShippingLineIds(client, factsLineIds([found])))
  let goodsOutstanding = false
  for (const [index, line] of found.lines.entries()) {
    const fact = facts.lines[index]!
    if (line.route === 'RETURN' && fact.approvedQty.sub(fact.receivedQty).sub(fact.scrappedQty).sub(fact.notArrivedQty).gt(0)) goodsOutstanding = true
    const units = number(payableQty({ ...fact, payBeforeGoods: fact.payBeforeGoods || Boolean(options.payBeforeGoods) }))
    if (!(units > 0)) continue
    const key = `line:${line.id}`
    if (leftOut.has(key)) continue
    const orderLine = orderLines.get(line.salesOrderLineId)
    if (!orderLine) refuse('A line of this case is no longer on the order.')
    const prior = takenOf(orderLine.id)
    const max = leftOf(orderLine.id)
    const ordered = number(orderLine.qty)
    // Units another refund already took are not paid again; a cancelled unit still comes off the order, for 0.
    // A single part of a kit is not a unit of the order line: it has no price of its own, only the amount agreed at approval.
    const part = line.componentProductId !== null
    const payable = part ? units : Math.max(0, Math.min(units, ordered - prior.qty))
    let proposed: number
    let proposedBase: number
    if (line.agreedNet !== null) {
      const approved = number(line.approvedQty)
      const before = caseRows.filter((row) => row.returnCaseLineId === line.id)
      const paidUnits = before.reduce((sum, row) => sum + number(line.route === 'CANCEL' ? row.qty : row.paidForQty), 0)
      proposed = Math.min(max, Math.max(0, shareOf(number(line.agreedNet), paidUnits, units, approved, minorUnits)))
      proposedBase = toBase(proposed)
    } else if (part) {
      proposed = 0
      proposedBase = 0
    } else {
      const listed = Math.max(0, shareOf(number(orderLine.totalForeign), prior.qty, payable, ordered, minorUnits))
      listPrices.set(key, listed)
      if (prior.qty + payable >= ordered - 1e-9) lastUnits.add(key)
      proposed = Math.min(max, listed)
      // The rest of the line in one currency is the rest of it in the other.
      const baseLeft = Math.max(0, round(number(orderLine.totalBase) - prior.base, 4))
      proposedBase = proposed === 0 ? 0 : proposed >= max ? baseLeft : fx === 1 ? proposed : Math.min(baseLeft, shareOf(number(orderLine.totalBase), prior.qty, payable, ordered, baseMinorUnits))
    }
    const foreign = amountFor(key, proposed, max)
    if (foreign !== proposed) listPrices.delete(key) // a typed amount is the price
    const base = foreign === proposed ? proposedBase : toBase(foreign)
    const cancel = line.route === 'CANCEL'
    rows.push({
      key, kind: cancel ? 'cancel' : 'return', caseLineId: line.id, amountId: null, salesOrderLineId: orderLine.id, productId: orderLine.productId,
      description: orderLine.description, qty: cancel ? payable : 0, paidForQty: cancel ? 0 : payable, amountForeign: foreign, amountBase: base,
      maxForeign: max, discountable: line.agreedNet === null && !part,
    })
    take(orderLine.id, part ? 0 : payable, foreign, base)
  }

  // Money without an item goes with the items; on its own it is payable once no goods are awaited (stage.ts).
  const amounts = await client.returnCaseAmount.findMany({ where: { caseId }, orderBy: { id: 'asc' } })
  // A choice this case has no row for is refused: ignoring it would refund what the person believes they left out or changed.
  // Money without an item is left out whole; goodwill for no particular item has one row, and one amount, per order line.
  const spread = (amount: (typeof amounts)[number]) => amount.kind !== 'SHIPPING' && !amount.salesOrderLineId
  const lineKeys = found.lines.map((line) => `line:${line.id}`)
  const leaveKeys = new Set([...lineKeys, ...amounts.map((amount) => `amount:${amount.id}`)])
  const amountKeys = new Set([
    ...lineKeys,
    ...amounts.flatMap((amount) => (spread(amount) ? order.lines.map((line) => `amount:${amount.id}:${line.id}`) : [`amount:${amount.id}`])),
  ])
  if ([...leftOut].some((key) => !leaveKeys.has(key)) || Object.keys(options.amounts ?? {}).some((key) => !amountKeys.has(key))) refuse(UNKNOWN_CHOICE)
  // Only the item rows that go into this refund: with every one left out, money without an item waits for the goods.
  const itemsPayable = rows.some((row) => row.qty > 0 || row.amountForeign > 0)
  const covered = new Set(found.refunds.map((refund) => refund.id))
  if (itemsPayable || !goodsOutstanding) {
    for (const amount of amounts) {
      if (amount.refundId && covered.has(amount.refundId)) continue
      const agreed = number(amount.agreedNet)
      const push = (key: string, kind: ReturnCaseAmountKind, lineId: string | null, want: number, max: number, description: string) => {
        const foreign = amountFor(key, Math.min(max, want), max)
        if (!(foreign > 0)) return
        const base = toBase(foreign)
        rows.push({
          key, kind: kind.toLowerCase() as CaseRefundRow['kind'], caseLineId: null, amountId: amount.id, salesOrderLineId: lineId,
          productId: lineId ? orderLines.get(lineId)?.productId ?? null : null, description, qty: 0, paidForQty: 0,
          amountForeign: foreign, amountBase: base, maxForeign: max, discountable: false,
        })
        if (lineId) take(lineId, 0, foreign, base)
      }
      const key = `amount:${amount.id}`
      if (leftOut.has(key)) continue
      if (amount.kind === 'SHIPPING') {
        const paid = [...priorLines, ...rows.filter((row) => row.kind === 'shipping').map((row) => ({ lineKind: 'shipping', totalForeign: row.amountForeign }))]
          .filter((row) => row.lineKind === 'shipping').reduce((sum, row) => sum + number(row.totalForeign), 0)
        push(key, 'SHIPPING', null, agreed, Math.max(0, round(number(order.shippingForeign) - paid, 4)), 'Shipping')
      } else if (amount.salesOrderLineId) {
        const orderLine = orderLines.get(amount.salesOrderLineId)
        if (!orderLine) refuse('An amount of this case names a line that is no longer on the order.')
        push(key, amount.kind, orderLine.id, agreed, leftOf(orderLine.id), amount.kind === 'FEE' ? orderLine.description : `Goodwill: ${orderLine.description}`)
      } else {
        // Goodwill for no item in particular: spread over the lines by what is left of each, by largest remainder, so that the
        // shares add up to what was agreed.
        // Money another open case claims on a line is left to that case, and money this case's own units still wait for is left to
        // them, so that all units are paid as approved.
        // All of it in money paid: a line was paid its price less its share of the order discount, and no more of it can go back.
        const others = await claimedByOtherCases(client, found.orderId, caseId, moneyPart)
        const own = await claimedByOwnCase(client, found.orderId, caseId, moneyPart)
        const here = (lineId: string) => rows.filter((row) => row.salesOrderLineId === lineId)
          .reduce((sum, row) => sum + row.amountForeign * (row.discountable ? moneyPart(lineId) : 1), 0)
        const left = (lineId: string) => Math.max(0, Math.min(leftOf(lineId), round(paidLeft(lineId) - here(lineId), 4)))
        const reserved = (lineId: string) => Math.max(0, (own.get(lineId) ?? 0) - here(lineId))
        const withoutOwn = (lineId: string) => Math.max(0, round(left(lineId) - reserved(lineId), 4))
        const unclaimed = (lineId: string) => Math.max(0, round(withoutOwn(lineId) - (others.get(lineId) ?? 0), 4))
        const sumOf = (of: (lineId: string) => number) => round(order.lines.reduce((sum, line) => sum + of(line.id), 0), 4)
        // With too little unclaimed (no case can be approved that way) it is spread over all that is left.
        const free = [unclaimed, withoutOwn, left].find((of) => sumOf(of) + 1e-9 >= Math.min(agreed, sumOf(leftOf))) ?? leftOf
        const shares = spreadWithin(agreed, order.lines.map((line) => ({ key: line.id, cap: free(line.id) })), minorUnits)
        for (const [lineId, share] of shares) push(`${key}:${lineId}`, amount.kind, lineId, share, leftOf(lineId), `Goodwill: ${orderLines.get(lineId)!.description}`)
      }
    }
  }

  // The ceiling the refund writer holds the order to: an order a rounding penny below its parts may be refunded up to them. An order
  // whose own total has gone back has nothing left: those pennies alone are not refunded.
  const limits = refundLimitsOfOrder(order, order.refunds)
  const refundedInFull = limits.stillRefundable < 0.005
  const orderLeft = refundedInFull ? 0 : limits.stillRefundableToCeiling
  const priorShipping = priorLines.filter((row) => row.lineKind === 'shipping')
  // In the order currency: the money left on the order, from the refunds' own figures where the rate makes a conversion inexact.
  const leftForeign = fx === 1 || refundedInFull ? orderLeft
    : limits.allNet
      ? Math.max(0, round(orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).net.plus(netRoundingShortfall(order)).toNumber() - sum(order.refunds, (refund) => number(refund.totalForeign)), 4))
      : round(orderLeft * fx, minorUnits)
  // What the ITEMS still have: the money left on the order, less the shipping not yet refunded.
  const itemsBase = Math.max(0, round(orderLeft - Math.max(0, number(order.shippingBase) - sum(priorShipping, (row) => number(row.totalBase))), 4))
  const itemsForeign = Math.max(0, round(leftForeign - Math.max(0, number(order.shippingForeign) - sum(priorShipping, (row) => number(row.totalForeign))), 4))
  // GOODWILL, FEES AND AGREED AMOUNTS ARE PAID OUT OF WHAT THE ITEMS WERE PAID, never out of the shipping's money (the units give way to
  // them below). Where they do not fit, goodwill nobody typed comes down; what was agreed or typed is refused.
  let goodwillReduced = false
  const stated = rows.filter((row) => !row.discountable && row.kind !== 'shipping')
  if (orderLeft >= 0.005 && sum(stated, (row) => row.amountBase) > itemsBase + 0.005) {
    const lowerable = stated.filter((row) => row.kind === 'goodwill' && options.amounts?.[row.key] === undefined)
    const others = stated.filter((row) => !lowerable.includes(row))
    const room = round(itemsForeign - sum(others, (row) => row.amountForeign), 4)
    if (room < -0.005 || sum(others, (row) => row.amountBase) > itemsBase + 0.005) {
      refuse(`Only ${itemsForeign.toFixed(minorUnits)} ${order.currency} without VAT is left of what the items of this order were paid.`)
    }
    const keep = spreadWithin(Math.max(0, room), lowerable.map((row) => ({ key: row.key, cap: row.amountForeign })), minorUnits)
    for (const row of lowerable) {
      const foreign = keep.get(row.key) ?? 0
      if (foreign >= row.amountForeign) continue
      row.amountForeign = foreign
      row.amountBase = toBase(foreign)
      goodwillReduced = true
    }
    // In another currency the converted shares may still be a rounding step above the base figure.
    const over = round(sum(stated, (row) => row.amountBase) - itemsBase, 4)
    const largest = [...lowerable].sort((a, b) => b.amountBase - a.amountBase)[0]
    if (over > 0 && largest) largest.amountBase = Math.max(0, round(largest.amountBase - over, 4))
  }

  // A row that records neither a unit nor money says nothing.
  const kept = rows.filter((row) => row.qty > 0 || row.amountForeign > 0)
  if (kept.length === 0 && found.lines.some((line) => line.route === 'CANCEL' && !neverShips.has(line.salesOrderLineId)
    && orderRoom(found.order).units(line.salesOrderLineId).gt(0)
    && number(line.approvedQty) > Math.max(number(line.stoppedQty), caseRows.filter((row) => row.returnCaseLineId === line.id).reduce((sum, row) => sum + number(row.qty), 0)))) {
    refuse('These units are still to be confirmed as stopped: confirm the stop first, then request the refund.')
  }
  if (kept.length === 0) {
    // Units still awaited whose money has already gone back: booking them in would not make anything payable.
    const room = orderRoom(found.order)
    const awaitedMoney = found.lines.some((line, index) => {
      const fact = facts.lines[index]!
      return line.route === 'RETURN' && fact.approvedQty.sub(fact.receivedQty).sub(fact.scrappedQty).sub(fact.notArrivedQty).gt(0)
        && lines.has(line.salesOrderLineId) && paidLeft(line.salesOrderLineId) > 0.005 && itemsBase > 0.005
    })
    const amountMoney = amounts.some((amount) => !(amount.refundId && covered.has(amount.refundId)) && number(amount.agreedNet) > 0
      && (amount.kind === 'SHIPPING' ? room.shipping() : room.itemMoney(amount.salesOrderLineId)))
    if (!goodsOutstanding || itemsPayable) refuse('Nothing is left to refund on this case.')
    refuse(awaitedMoney || amountMoney ? 'Nothing can be refunded yet: the goods are not booked in.' : 'Nothing is left to refund on these items: their money has already been paid back.')
  }

  const postedInvoiceCodes = await readPostedInvoiceTaxCodes(client as never, found.orderId, order.accountingInvoiceId)
  const netOf = (amountOf: (row: CaseRefundRow) => number) => {
    const byLine = new Map<string, number>()
    for (const row of kept) if (row.discountable && row.salesOrderLineId) byLine.set(row.salesOrderLineId, (byLine.get(row.salesOrderLineId) ?? 0) + amountOf(row))
    return byLine
  }
  const discountOn = async (refundedNetByLine: ReadonlyMap<string, number>): Promise<OrderDiscountPart[]> => {
    const reversal = await orderDiscountReversalParts(client, { orderId: found.orderId, order, fxRate: fx, refundedNetByLine, caseRefund: true, postedInvoiceCodes })
    if ('error' in reversal) refuse(reversal.error)
    return reversal.parts
  }
  let discountParts = await discountOn(netOf((row) => row.amountForeign))
  let discountMoved = false
  let reduced = false
  const totals = () => ({
    totalForeign: round(sum(kept, (row) => row.amountForeign) - sum(discountParts, (part) => part.foreign), 4),
    totalBase: round(sum(kept, (row) => row.amountBase) - sum(discountParts, (part) => part.base), 4),
  })

  // THE CASE'S OWN UNITS are paid their price, never more than what is left of the money paid for their line and for the items
  // (case-refund-money.ts), and are not refused for money already given back. The shipping not yet refunded is not theirs; a refund
  // without a line took the items' money. Shipping this refund itself pays comes on top.
  const ownShipping = kept.filter((row) => row.kind === 'shipping')
  const forItems = (left: number, charged: unknown, repaid: number, own: number) =>
    Math.min(left, round(Math.max(0, left - Math.max(0, number(charged) - repaid)) + own, 4))
  const fixed = sum(kept.filter((row) => !row.discountable), (row) => row.amountBase)
  if (orderLeft >= 0.005 && fixed <= orderLeft + 0.005 && kept.some((row) => row.discountable)) {
    const before = totals()
    // Money somebody stated (goodwill, a fee, an agreed amount) is paid as stated: the units give way to it, not the reverse.
    const capBase = Math.max(fixed, forItems(orderLeft, order.shippingBase, sum(priorShipping, (row) => number(row.totalBase)), sum(ownShipping, (row) => row.amountBase)))
    const fixedForeign = sum(kept.filter((row) => !row.discountable), (row) => row.amountForeign)
    const capForeign = Math.max(fixedForeign,
      forItems(leftForeign, order.shippingForeign, sum(priorShipping, (row) => number(row.totalForeign)), sum(ownShipping, (row) => row.amountForeign)))

    const groupOfPart = (part: OrderDiscountPart) => part.entry?.taxRateId ?? ''
    // What is left of the money paid for each line, less what this refund states on it; and of the line's share of the discount.
    const room = new Map([...lines].map(([id, line]) => [id, round(paidLeft(id)
      - sum(kept.filter((row) => !row.discountable && row.salesOrderLineId === id), (row) => row.amountForeign), 4)]))
    const takenBase = new Map([...lines].map(([id]) => [id, sum(priorLines.filter((row) => row.salesOrderLineId === id && row.lineKind !== 'shipping' && row.lineKind !== 'discount'), (row) => number(row.totalBase))
      + sum(kept.filter((row) => !row.discountable && row.salesOrderLineId === id), (row) => row.amountBase)]))
    const unreversed = new Map([...lines].map(([id, line]) => [id, Math.max(0, round(line.share - had.get(id)!.discount, 4))]))
    const listed = new Map([...lines].map(([id]) => [id, had.get(id)!.list + sum(kept.filter((row) => !row.discountable && row.salesOrderLineId === id), (row) => row.amountForeign)]))
    let bound = false
    const units = kept.filter((row) => row.discountable).map((row) => {
      const id = row.salesOrderLineId!
      const line = lines.get(id)!
      const stated = !listPrices.has(row.key) // a typed amount
      const price = stated ? row.amountForeign : listPrices.get(row.key)!
      // The last units of the line take the rest of its discount, so no penny of the line is left behind.
      const last = !stated && lastUnits.has(row.key)
      const unit = 1 / 10 ** minorUnits + 1e-9
      const share = (line.share * (row.qty || row.paidForQty)) / line.qty
      // (More than a minor unit apart it is not rounding: an agreed amount before them took none of the discount.)
      const part = stated ? (line.total > 0 ? (line.share * price) / line.total : 0) : last && Math.abs(unreversed.get(id)! - share) <= unit ? unreversed.get(id)! : share
      const discount = Math.min(unreversed.get(id)!, round(part, minorUnits))
      const after = Math.max(0, round(price - discount, 4))
      const left = Math.max(0, room.get(id)!)
      const rounding = last && Math.abs(left - after) <= unit
      const money = rounding ? left : Math.min(after, left)
      if (!rounding && money < after - 0.005) bound = true
      // Where the line's money is used up, the row takes the rest of the line, so that its sale and discount are both given back.
      const exhausted = !stated && money >= left - 0.005
      // What the line still has at its own price, beside everything else this refund takes of it.
      const free = Math.max(0, round(line.total - listed.get(id)!, 4))
      const amount = exhausted ? free : Math.min(free, stated ? row.amountForeign : free, round(money + discount, 4))
      room.set(id, round(left - money, 4))
      listed.set(id, listed.get(id)! + amount)
      unreversed.set(id, Math.max(0, round(unreversed.get(id)! - Math.max(0, amount - money), 4)))
      return { row, money: Math.min(money, amount), amount }
    })
    const short = units.some(({ row }) => (listPrices.get(row.key) ?? 0) > row.amountForeign + 1e-9)
    // The discount worked out per tax group may leave the units more than their lines have left.
    const over = before.totalForeign - fixedForeign - sum(units, (unit) => unit.money) > 1 / 10 ** minorUnits + 1e-9
    if (bound || over || short || before.totalBase > capBase + 0.005) {
      const wanted = round(fixedForeign + sum(units, (unit) => unit.money), 4)
      // Less than that left for the items: every row's money gives way in proportion, and its amount with it.
      if (wanted > capForeign + 1e-9) {
        const keep = spreadWithin(round(capForeign - fixedForeign, 4), units.map((unit) => ({ key: unit.row.key, cap: unit.money })), minorUnits)
        for (const unit of units) {
          const less = round(unit.money - (keep.get(unit.row.key) ?? 0), 4)
          unit.money = round(unit.money - less, 4)
          unit.amount = Math.max(unit.money, round(unit.amount - less, 4))
        }
      }
      // All the discount not reversed yet, per group: what a refund of every unit would reverse.
      const all = await discountOn(new Map(order.lines.map((line) => [line.id, number(line.totalForeign)])))
      const parts: OrderDiscountPart[] = []
      for (const group of new Set(units.map((unit) => groupOfLine(unit.row.salesOrderLineId)))) {
        const mine = units.filter((unit) => groupOfLine(unit.row.salesOrderLineId) === group)
        const rest = all.find((part) => groupOfPart(part) === group)
        // No more discount than is left to reverse: the rows come down instead, for the same money.
        let over = round(sum(mine, (unit) => unit.amount - unit.money) - (rest?.foreign ?? 0), 4)
        for (const unit of mine) {
          const less = Math.max(0, Math.min(over, round(unit.amount - unit.money, 4)))
          unit.amount = round(unit.amount - less, 4)
          over = round(over - less, 4)
        }
        const foreign = round(sum(mine, (unit) => unit.amount - unit.money), 4)
        if (foreign > 0 && rest) parts.push({ foreign, base: fx === 1 ? foreign : foreign >= rest.foreign - 0.005 ? rest.base : Math.min(rest.base, toBase(foreign)), entry: rest.entry })
      }
      // The base figure left of each line, beside everything else this refund takes of it.
      const baseFree = new Map<string, number>()
      const endsLine = (id: string) => had.get(id)!.list + sum(kept.filter((row) => !row.discountable && row.salesOrderLineId === id), (row) => row.amountForeign)
        + sum(units.filter((unit) => unit.row.salesOrderLineId === id), (unit) => unit.amount) >= lines.get(id)!.total - 1e-9
      for (const { row, amount } of units) {
        const id = row.salesOrderLineId!
        const free = baseFree.get(id) ?? round(number(orderLines.get(id)!.totalBase) - takenBase.get(id)!, 4)
        const whole = amount > 0 && endsLine(id)
        const base = fx === 1 ? amount : Math.max(0, Math.min(free, whole && units.filter((unit) => unit.row.salesOrderLineId === id).at(-1)!.row === row ? free : toBase(amount)))
        baseFree.set(id, round(free - base, 4))
        Object.assign(row, { amountForeign: amount, amountBase: base })
      }
      discountParts = parts
      discountMoved = true
      reduced = bound || wanted > capForeign + 1e-9
        || units.some(({ row }) => (listPrices.get(row.key) ?? 0) - row.amountForeign > 1 / 10 ** minorUnits + 1e-9)
      // Where the money left decides, the base figure is that money's, to the last decimal.
      if (fx !== 1 && wanted >= capForeign - 0.005) {
        const off = round(capBase - totals().totalBase, 4)
        const largest = units.reduce((found, unit) => (unit.amount > found.amount ? unit : found), units[0]!)
        largest.row.amountBase = Math.max(0, round(largest.row.amountBase + off, 4))
      }
    }
  }
  const discountForeign = sum(discountParts, (part) => part.foreign)
  const { totalForeign, totalBase } = totals()

  // An order already refunded in full by amount has no money left: units still come off it, for 0.
  if (orderLeft < 0.005 && totalBase > 0) {
    const free = kept.filter((row) => row.qty > 0).map((row) => ({ ...row, amountForeign: 0, amountBase: 0, maxForeign: 0 }))
    if (free.length === 0) refuse('This order has already been refunded in full.')
    return {
      orderId: found.orderId, currency: order.currency, rows: free, discountForeign: 0, discountParts: [], totalForeign: 0, totalBase: 0,
      ...(free.some((row) => (listPrices.get(row.key) ?? 0) > 0) ? { reduced: true as const } : {}), ...(goodwillReduced ? { goodwillReduced: true as const } : {}),
    }
  }
  if (totalBase > orderLeft + 0.005) refuse(`Only ${orderLeft.toFixed(2)} (without VAT, in the base currency) is left to refund on this order.${uncountedStoreCreditReason(order, order.currency) ? ` ${uncountedStoreCreditReason(order, order.currency)}` : ''}`)

  if (totalBase > 0) {
    const refusal = await unbookedSaleRefusal(client, found.orderId, order)
    if (refusal) refuse(refusal)
  }

  // A refund that covers the whole order must not leave goods on it that would still be sent. Units of another case of the
  // order count as not to be sent once they are confirmed as stopped, not on its approval alone.
  let warning: string | undefined
  if (totalBase > 0 && limits.wouldBeFull(totalBase)) {
    const units = await readOrderLineUnits(client, found.orderId)
    const otherCancels = await client.returnCaseLine.findMany({
      where: { route: 'CANCEL', componentProductId: null, returnCase: { orderId: found.orderId, id: { not: caseId }, decidedAt: { not: null }, rejectedAt: null, withdrawnAt: null } },
      select: { id: true, salesOrderLineId: true, approvedQty: true, stoppedQty: true },
    })
    const sum = (list: ReadonlyArray<{ salesOrderLineId: string | null; qty: unknown }>, lineId: string) =>
      list.filter((row) => row.salesOrderLineId === lineId).reduce((total, row) => total + Math.max(0, number(row.qty)), 0)
    for (const [lineId, line] of units) {
      if (line.neverShips) continue
      // Of the other cases' units, those no refund records yet (the recorded ones are counted in `caseRows`).
      let stopped = 0
      let approved = 0
      for (const other of otherCancels.filter((entry) => entry.salesOrderLineId === lineId)) {
        const recorded = sum(caseRows.filter((row) => row.returnCaseLineId === other.id), lineId)
        stopped += Math.max(0, Math.min(number(other.stoppedQty), number(other.approvedQty)) - recorded)
        approved += Math.max(0, number(other.approvedQty) - recorded)
      }
      const toSend = line.ordered.sub(line.shipped).sub(line.cancelledOutside).toNumber() - sum(caseRows, lineId) - sum(kept, lineId)
      if (toSend - approved > 1e-9) warning = WHOLE_ORDER_WITH_GOODS
      else if (toSend - stopped > 1e-9) warning ??= OTHER_CASE_NOT_STOPPED
    }
  }
  // The writer's own rule for a gift card on a discounted order, said here so the request stops before anything is confirmed.
  warning = giftCardDiscountRefusal({
    reversalParts: discountParts.length, refundedNetByLine: netOf((row) => row.amountForeign), lines: order.lines,
    giftCardLineIds: postedInvoiceCodes?.giftCardLineIds, alreadyRefunded: order.refunds.some((made) => made.lines.some((line) => line.salesOrderLineId)),
  }) ?? warning
  return { orderId: found.orderId, currency: order.currency, rows: kept, discountForeign, discountParts, ...(discountMoved ? { discountMoved } : {}), ...(reduced ? { reduced: true as const } : {}), ...(goodwillReduced ? { goodwillReduced: true as const } : {}), totalForeign, totalBase, ...(warning ? { warning } : {}) }
}

/**
 * MONEY GOES BACK ONLY FOR A SALE THAT WAS BOOKED, by the ordinary refund's own rule (refund-status-rule.ts). A case hold hides an order that is
 * still waiting for its payment behind ON_HOLD, so the status from before the hold is judged; an order on hold with nothing booked is one waiting
 * for its payment too. Units are still cancelled at 0.
 */
export async function unbookedSaleRefusal(
  client: Tx,
  orderId: string,
  order: { status: string; returnHoldAt: Date | null; invoiceNumber: string | null; paidAt: Date | null },
): Promise<string | null> {
  const held = order.status === 'ON_HOLD' && order.returnHoldAt
    // Only a hold in force: a released one keeps the status of its own time. Of two, the later move is the true one.
    ? await client.returnCase.findFirst({
        where: { orderId, statusBeforeHold: { not: null }, holdSetAt: { not: null }, holdReleasedAt: null },
        orderBy: { holdSetAt: 'desc' },
        select: { statusBeforeHold: true },
      })
    : null
  const status = held?.statusBeforeHold ?? order.status
  const hasPayment = await client.payment.count({ where: { orderId, refundId: null } }) > 0
  const refusal = manualRefundStatusRefusal(status === 'ON_HOLD' ? 'PENDING_PAYMENT' : status, { hasPayment, hasInvoice: Boolean(order.invoiceNumber), paidAt: order.paidAt })
  if (!refusal) return null
  return 'This order has not been paid or invoiced, so no money can go back. If a payment has arrived, record it on the order first. To cancel the units without money, set every amount to 0.'
}

/** What a person was shown, to be compared with what is requested. */
export const proposalVersion = (proposal: CaseRefundProposal & { grossForeign?: string | null }): string => createHash('sha256')
  .update(approvedPart(proposal)).update(JSON.stringify(proposal.grossForeign ?? null)).digest('hex')

class Preview {
  constructor(readonly proposal: CaseRefundProposal & { grossForeign: string | null }) {}
}

/**
 * The proposal as `requestCaseRefund` will make it: what is on record as not to be sent is confirmed first, so a screen shows the
 * same rows as the request. Nothing is kept: the transaction is always rolled back. It also says what the refund comes to with VAT.
 */
export async function previewCaseRefund(caseId: string, options: CaseRefundOptions = {}): Promise<CaseRefundProposal & { grossForeign: string | null }> {
  const located = await db.returnCase.findUnique({ where: { id: caseId }, select: { orderId: true } })
  if (!located) throw new ReturnCaseError('case_not_found', 'return case not found')
  // Read before the transaction: it has its own connection.
  const settings = await getAccountingSettings()
  const scheme = { euVatScheme: await euVatSchemeSnapshotOn(settings) }
  try {
    return await db.$transaction(async (tx): Promise<never> => {
      await lockSalesOrder(tx, located.orderId)
      await confirmOnRecord(tx, located.orderId, caseId)
      const proposal = await proposeCaseRefund(tx, caseId, options)
      const warning = proposal.warning ?? await overpaidWithVat(tx, proposal, settings.reverseChargeSalesTaxType, scheme)
      throw new Preview({ ...proposal, ...(warning ? { warning } : {}), grossForeign: await readProposalGross(tx, proposal, settings.reverseChargeSalesTaxType, scheme) })
    }, TX_OPTIONS)
  } catch (error) {
    if (error instanceof Preview) return error.proposal
    throw error
  }
}

/** Confirm the units that are on record as not to be sent, on the case and on the order's other cases. Returns the cases changed. */
export async function confirmOnRecord(tx: Tx, orderId: string, caseId: string): Promise<string[]> {
  const found = await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { decidedAt: true, rejectedAt: true, withdrawnAt: true } })
  if (!found.decidedAt || found.rejectedAt || found.withdrawnAt) return []
  // The order's other cases too: their units count as not to be sent only once confirmed.
  const siblings = await tx.returnCase.findMany({
    where: { orderId, decidedAt: { not: null }, rejectedAt: null, withdrawnAt: null }, select: { id: true }, orderBy: { id: 'asc' },
  })
  const changed: string[] = []
  for (const { id } of siblings) if (await autoConfirmStoppedInTx(tx, orderId, id)) changed.push(id)
  return changed
}

export type RequestCaseRefundInput = CaseRefundOptions & {
  /** `proposalVersion` of what was shown: a request for something else is refused. */
  expected?: string
  caseId: string
  /** The same key asks the same thing once: a repeat answers with the refund already made. */
  idempotencyKey: string
  actorId: string | null
  /** The webshop's own parts of the refund, run in the refund's transaction (case-refund-steps.ts). It must pass the same ones it passed to `cancelWithRefund`. */
  beforeRefund?: CaseRefundStep
  issueStoreCredit?: StoreCreditStep
  /**
   * A person refunds a case the webshop makes the refund of, without its steps: store credit and gift cards of the shop are then not handled.
   * Needs `actorId`; the caller has checked `sales.refund`. Recorded on the case.
   */
  withoutShopSteps?: boolean
}

export type RequestCaseRefundResult = {
  refundId: string
  replayed: boolean
  /** The refund is recorded, and something after it needs a person or a retry. */
  warning?: string
}

/** What the person approved: the rows with their units and money, and the totals. Not what is merely left over (`maxForeign`). */
const approvedPart = (proposal: CaseRefundProposal): string => JSON.stringify([
  proposal.rows.map((row) => [row.key, row.qty, row.paidForQty, row.amountForeign, row.amountBase]),
  proposal.discountForeign, proposal.totalForeign, proposal.totalBase,
  // The discount's split between the VAT rates: it can move with every total as it was.
  proposal.discountMoved ?? false, proposal.discountParts.map((part) => [part.entry?.taxRateId ?? null, part.foreign, part.base]),
])

/** What a moved discount hands the refund service: exactly these parts. */
const movedParts = (proposal: CaseRefundProposal): ReturnCaseRefundRequest['discountParts'] => (proposal.discountMoved
  ? proposal.discountParts.map((part) => ({ taxRateId: part.entry?.taxRateId ?? null, entry: part.entry, foreign: part.foreign, base: part.base }))
  : undefined)

export const fingerprintOf = (input: RequestCaseRefundInput): string => createHash('sha256').update(JSON.stringify([
  input.caseId,
  [...(input.leaveOut ?? [])].sort(),
  Object.entries(input.amounts ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  input.payBeforeGoods ? input.payBeforeGoods.reason.trim() : null,
])).digest('hex')

export async function findRequest(client: Tx, input: RequestCaseRefundInput): Promise<RequestCaseRefundResult | null> {
  const events = await client.returnCaseEvent.findMany({ where: { caseId: input.caseId, code: 'refund_requested' }, select: { data: true } })
  for (const event of events) {
    const data = event.data as { key?: string; fingerprint?: string; refundId?: string } | null
    if (data?.key !== input.idempotencyKey) continue
    if (data.fingerprint !== fingerprintOf(input)) throw new ReturnCaseError('idempotency_conflict', 'this retry key was used for a different request')
    const made = await client.salesOrderRefund.findUnique({ where: { id: data.refundId! }, select: { deletedAt: true } })
    if (made?.deletedAt) refuse('This request was withdrawn. Start a new one.')
    return { refundId: data.refundId!, replayed: true }
  }
  return null
}

export const CHANGED_SINCE_SHOWN = 'The case or the order changed since this was shown. Check the figures and request it again.'
const REPEATED = 'This refund has already been requested.'
const CHANGED = 'The case or the order changed while the refund was being requested. Check it and try again.'

/**
 * The refund rows of a proposal and what the refund writer does with them on the case: the rows are marked with their case lines, the case's
 * amounts as covered, and the case is restaged with the `refund_requested` event. `beforeStage` runs before that restage, in the same
 * transaction. The `check` refuses nothing: a caller that reads the proposal outside the writer's transaction sets its own.
 */
export function buildCaseRequest(
  proposal: CaseRefundProposal,
  input: {
    caseId: string
    /** Recorded on the event: the same key asks the same thing once. */
    key: string
    fingerprint: string
    actorId: string | null
    payBeforeGoods?: { reason: string } | null
    now: Date
    beforeStage?: (tx: Tx, refundId: string) => Promise<void>
  },
): { lines: RefundRequestLine[]; request: ReturnCaseRefundRequest } {
  const lines: RefundRequestLine[] = proposal.rows.map((row) => ({
    lineId: row.salesOrderLineId,
    productId: row.kind === 'shipping' ? null : row.productId,
    description: row.description,
    qty: row.qty,
    totalForeign: row.amountForeign,
    totalBase: row.amountBase,
    lineKind: row.kind === 'shipping' ? 'shipping' : 'sale',
  }))
  const request: ReturnCaseRefundRequest = {
    discountable: proposal.rows.map((row) => row.discountable),
    discountParts: movedParts(proposal),
    check: async () => null,
    apply: async (tx, created) => {
      await tx.salesOrderRefund.update({ where: { id: created.refundId }, data: { returnCaseId: input.caseId } })
      for (const [index, row] of proposal.rows.entries()) {
        if (row.caseLineId) {
          await tx.salesOrderRefundLine.update({ where: { id: created.lineIds[index]! }, data: { returnCaseLineId: row.caseLineId, paidForQty: row.paidForQty || null } })
        }
        if (row.amountId) await tx.returnCaseAmount.update({ where: { id: row.amountId }, data: { refundId: created.refundId } })
      }
      const payBeforeSet: string[] = []
      if (input.payBeforeGoods) {
        const erased = (await tx.salesOrder.findUniqueOrThrow({ where: { id: proposal.orderId }, select: { erasedAt: true } })).erasedAt !== null
        for (const row of proposal.rows) {
          if (row.kind !== 'return') continue
          const set = await tx.returnCaseLine.updateMany({ where: { id: row.caseLineId!, payBeforeGoods: false }, data: { payBeforeGoods: true, payBeforeGoodsReason: erased ? null : input.payBeforeGoods.reason.trim() } })
          if (set.count > 0) payBeforeSet.push(row.caseLineId!)
        }
      }
      await input.beforeStage?.(tx, created.refundId)
      await restageReturnCase(tx, input.caseId, {
        code: 'refund_requested',
        now: input.now,
        actorId: input.actorId,
        data: {
          key: input.key, fingerprint: input.fingerprint, refundId: created.refundId, payBeforeSet,
          rows: proposal.rows.map((row) => ({ key: row.key, qty: row.qty, paidForQty: row.paidForQty, amountForeign: row.amountForeign })),
        },
      })
    },
  }
  return { lines, request }
}

/** Whether the webshop makes this case's refund (shop-steps.ts). */
export async function shopRefundsThis(tx: Prisma.TransactionClient, caseId: string): Promise<boolean> {
  return shopMakesRefund(await tx.returnCaseEvent.findMany({ where: { caseId, code: CANCEL_WITH_REFUND_EVENT }, select: { code: true, data: true } }))
}

/** Request the refund the case can request now. */
export async function requestCaseRefund(input: RequestCaseRefundInput, now: Date = new Date()): Promise<RequestCaseRefundResult> {
  if (!input.idempotencyKey.trim()) throw new ReturnCaseError('invalid_input', 'no retry key')
  if (!(await readReturnCasesEnabled(db))) throw new ReturnCaseError('switched_off', 'return cases are switched off')
  if (input.beforeRefund || input.issueStoreCredit) {
    const { requestCaseRefundWithSteps } = await import('@/lib/domain/returns/case-refund-steps')
    return requestCaseRefundWithSteps(input, now)
  }

  // Confirm first what is on record, so units the warehouse will not send can be refunded at once.
  const located = await db.returnCase.findUnique({ where: { id: input.caseId }, select: { orderId: true } })
  if (!located) throw new ReturnCaseError('case_not_found', 'return case not found')
  // Read before the transaction: it has its own connection.
  const settings = await getAccountingSettings()
  const scheme = { euVatScheme: await euVatSchemeSnapshotOn(settings) }
  const prepared = await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, located.orderId)
    const repeat = await findRequest(tx, input)
    if (repeat) return { repeat }
    const shops = await shopRefundsThis(tx, input.caseId)
    if (shops && !input.withoutShopSteps) refuse(SHOP_MAKES_REFUND)
    if (shops && !input.actorId) refuse("Only a person can refund without the shop's steps.")
    const found = await tx.returnCase.findUniqueOrThrow({ where: { id: input.caseId }, select: { number: true } })
    for (const id of await confirmOnRecord(tx, located.orderId, input.caseId)) await restageReturnCase(tx, id, { code: 'stop_confirmed', now, data: { automatic: true } })
    const proposal = await proposeCaseRefund(tx, input.caseId, input)
    const unfit = proposal.warning ?? await overpaidWithVat(tx, proposal, settings.reverseChargeSalesTaxType, scheme)
    if (unfit) refuse(unfit)
    // With the VAT on it: a rate changed since it was shown changes the figure the person agreed to.
    if (input.expected !== undefined && input.expected !== proposalVersion({ ...proposal, grossForeign: await readProposalGross(tx, proposal, settings.reverseChargeSalesTaxType, scheme) })) refuse(CHANGED_SINCE_SHOWN)
    return { number: found.number, proposal, shops }
  }, TX_OPTIONS)
  if ('repeat' in prepared) return prepared.repeat!
  const { proposal, number: caseNumber, shops } = prepared

  const asked = approvedPart(proposal)
  let createdId: string | null = null
  let underLock: string | null = null
  const { lines, request } = buildCaseRequest(proposal, {
    caseId: input.caseId, key: input.idempotencyKey, fingerprint: fingerprintOf(input), actorId: input.actorId, payBeforeGoods: input.payBeforeGoods, now,
    beforeStage: async (tx, refundId) => {
      createdId = refundId
      if (shops) await restageReturnCase(tx, input.caseId, { code: REFUND_WITHOUT_SHOP_STEPS_EVENT, now, actorId: input.actorId, data: { refundId } })
    },
  })
  request.check = async (tx) => {
    underLock = null
    try {
      if (await findRequest(tx, input)) underLock = REPEATED
      else {
        const again = await proposeCaseRefund(tx, input.caseId, input)
        underLock = again.warning ?? await overpaidWithVat(tx, again, settings.reverseChargeSalesTaxType, scheme) ?? (approvedPart(again) !== asked ? CHANGED : null)
        // Booked as worked out here, under the lock, never as worked out before it.
        request.discountParts = movedParts(again)
      }
    } catch (error) {
      if (!(error instanceof ReturnCaseError)) throw error
      underLock = error.message
    }
    return underLock
  }

  const { createRefund } = await import('@/app/actions/sales')
  const result = await createRefund(proposal.orderId, lines, `Return case ${caseNumber}`, undefined, {
    internalBypassToken: INTERNAL_ACTION_BYPASS,
    // Money back waits to be paid. Units cancelled for 0 have nothing to wait for.
    waitForPayment: proposal.totalBase > 0,
    enforcePerTargetBalances: true,
    returnCaseRequest: request,
  })
  if (!result.success) {
    const repeat = await findRequest(db, input)
    if (repeat) return repeat
    refuse(underLock ?? result.error ?? 'The refund was not created.')
  }
  if (!createdId) {
    const repeat = await findRequest(db, input)
    if (repeat) return repeat
    refuse(result.error ?? 'The refund was not created.')
  }
  return { refundId: createdId, replayed: false, ...(result.warning ? { warning: result.warning } : {}) }
}
