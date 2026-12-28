/**
 * REFUNDS MADE OUTSIDE A RETURN CASE, AND WHAT CASES STILL OWE. One unit, and one sum of money, is paid back once.
 *
 * An operator's refund of the order may take only what no open case still claims (`operatorRefundBesideCases`: approved,
 * and while the switch is on also requests not yet decided). The cases of an order together never claim more money than the
 * order has left (`assertCasesWithinOrderMoney`). A
 * refund that has already happened (a shop refund, a chargeback, an order amendment) is always recorded; where it takes
 * what a case claims, the case gets a question, and the units it gave back are marked on the case so they are not paid
 * again (`recordRefundBesideCases`). Both run inside the refund's transaction, under the order lock.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { readOrderLineUnits } from '@/lib/domain/returns/availability'
import { PAID_UNITS_SELECT, paidUnitsOf } from '@/lib/domain/returns/case-paid-units'
import { coverRows, type CaseCover } from '@/lib/domain/returns/case-cover'
import { owedRests, REST_EVENT_CODES, type RestName } from '@/lib/domain/returns/owed-rest'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { refundLimits } from '@/lib/domain/sales/refund-limits'

type Tx = Prisma.TransactionClient

export const REFUNDED_OUTSIDE_QUESTION = 'refunded_outside'

/** `bookedUnshippedQty`: how many of the row's units the refund takes from those not yet sent. */
export type BesideRow = { lineId?: string | null; qty: number; totalForeign?: number | null; totalBase: number; lineKind?: string | null; bookedUnshippedQty: number }

const number = (value: unknown): number => toDecimal((value ?? 0) as never).toNumber()

/**
 * `undecided`: also requests nobody has decided yet, by what was asked. A "not known" case (goods that came back and nobody
 * asked for anything) claims nothing until it is decided, unless it is `own`.
 */
/** The money of the rests still owed, as amounts claimed: what will be asked for, its share of the order discount taken off. */
function owedRestAmounts(events: ReadonlyArray<{ code: string; data: unknown }>) {
  type Intent = RestName & { lines: Array<{ salesOrderLineId: string | null; shipping: boolean; totalForeign: number }>; discount?: Array<{ foreign: number }> }
  return owedRests<Intent>(events).flatMap((intent) => {
    const listed = intent.lines.reduce((sum, line) => sum + line.totalForeign, 0)
    const paid = listed > 0 ? (listed - (intent.discount ?? []).reduce((sum, part) => sum + part.foreign, 0)) / listed : 0
    return intent.lines.map((line) => ({
      kind: line.shipping ? 'SHIPPING' as const : 'GOODWILL' as const,
      salesOrderLineId: line.shipping ? null : line.salesOrderLineId,
      agreedNet: line.totalForeign * paid,
      refundId: null,
      rest: true,
    }))
  })
}

async function readClaims(tx: Tx, orderId: string, options: { exceptRefundId?: string; undecided?: boolean; own?: string } = {}) {
  const { exceptRefundId } = options
  const requested: Prisma.ReturnCaseWhereInput = { OR: [{ decidedAt: { not: null } }, { kind: { not: 'UNKNOWN' } }, ...(options.own ? [{ id: options.own }] : [])] }
  const cases = await tx.returnCase.findMany({
    where: { orderId, AND: [options.undecided ? requested : { decidedAt: { not: null } }], rejectedAt: null, withdrawnAt: null, stage: { not: 'CLOSED' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, number: true, openQuestion: true, kind: true, createdAt: true, decidedAt: true,
      lines: {
        select: {
          id: true, salesOrderLineId: true, componentProductId: true, route: true, requestedRoute: true, requestedQty: true,
          approvedQty: true, receivedQty: true, scrappedQty: true, notArrivedQty: true, agreedNet: true,
        },
      },
      amounts: { select: { kind: true, salesOrderLineId: true, agreedNet: true, refundId: true } },
      refunds: { where: { deletedAt: null }, select: { id: true } },
      events: { where: { code: { in: [...REST_EVENT_CODES] } }, orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true, data: true } },
    },
  })
  if (cases.length === 0) return null
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      shippingForeign: true, fxRateToBase: true, totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true,
      lines: { select: { id: true, qty: true, totalForeign: true } },
      refunds: {
        where: { deletedAt: null, ...(exceptRefundId ? { id: { not: exceptRefundId } } : {}) },
        select: { returnCaseCover: true, lines: { select: { salesOrderLineId: true, lineKind: true, returnCaseLineId: true, qty: true, totalForeign: true, bookedUnshippedQty: true, ...PAID_UNITS_SELECT } } },
      },
    },
  })
  const prior = order.refunds.flatMap((refund) => refund.lines)
  // Units of a case that refunds have already given back: its own rows, and the parts refunds made elsewhere covered.
  const answered = [...prior.filter((row) => row.returnCaseLineId), ...coverRows(order.refunds)]
  const orderLines = new Map(order.lines.map((line) => [line.id, line]))
  const open = cases.map((found) => ({
    ...found,
    units: found.lines.flatMap((line) => {
      const paid = answered.filter((row) => row.returnCaseLineId === line.id).reduce((sum, row) => sum + (number(row.qty) || number(row.paidForQty)), 0)
      const orderLine = orderLines.get(line.salesOrderLineId)
      if (!orderLine) return []
      // Undecided: what was asked (at most the line), and goods already booked in, as readCaseClaims counts them.
      const decided = found.decidedAt !== null
      const asked = number(decided ? line.approvedQty : line.requestedQty)
      const held = line.componentProductId === null ? Math.min(asked, number(orderLine.qty)) : asked
      const arrived = number(line.receivedQty) + number(line.scrappedQty)
      const claimed = decided ? number(line.approvedQty) : Math.max(held, arrived)
      const route = decided ? line.route : arrived > 0 ? 'RETURN' as const : line.requestedRoute
      const units = claimed - paid - number(line.notArrivedQty)
      if (!(units > 0) || (decided && !route)) return []
      // A single part of a kit has no price of its own: it claims the amount agreed for it, and never the price of a kit.
      const money = line.agreedNet !== null
        ? (number(line.agreedNet) * units) / number(line.approvedQty)
        : line.componentProductId !== null ? 0 : (number(orderLine.totalForeign) * units) / number(orderLine.qty)
      return [{ caseLineId: line.id, salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, route, units, money, discountable: line.agreedNet === null }]
    }),
    owedAmounts: [
      ...found.amounts.filter((amount) => !found.refunds.some((refund) => refund.id === amount.refundId)).map((amount) => ({ ...amount, rest: false })),
      // A second request still owed is money of this case, though no amount or unit of it is left open.
      ...owedRestAmounts(found.events),
    ],
  }))
  return { cases: open, prior, order, orderLines, sent: await readOrderLineUnits(tx, orderId) }
}

type Claims = NonNullable<Awaited<ReturnType<typeof readClaims>>>

/** Item prices are before the order discount, which is off the items and not the shipping: the part of a price that was paid. */
function paidShare(claims: Claims, netOrderTotal: number): number {
  const listed = [...claims.orderLines.values()].reduce((sum, line) => sum + number(line.totalForeign), 0)
  const paid = netOrderTotal * (number(claims.order.fxRateToBase) || 1) - number(claims.order.shippingForeign)
  return listed > 0 ? Math.min(1, Math.max(0, paid / listed)) : 1
}

/** Units of the order line that these claims take: whole units, and for single parts as many kits as they break into. */
function orderUnitsOf(units: ReadonlyArray<{ componentProductId: string | null; units: number }>, requirements: ReadonlyArray<{ productId: string; factor: unknown }> = []): number {
  const whole = units.filter((unit) => unit.componentProductId === null).reduce((sum, unit) => sum + unit.units, 0)
  const broken = requirements.map((requirement) => {
    const claimed = units.filter((unit) => unit.componentProductId === requirement.productId).reduce((sum, unit) => sum + unit.units, 0)
    const factor = number(requirement.factor)
    return factor > 0 ? Math.ceil(claimed / factor - 1e-9) : 0
  })
  return whole + Math.max(0, ...broken)
}

/** The cases whose claims these refund rows would eat into, and whether it is the money over the whole order. */
function overlaps(claims: Claims, rows: readonly BesideRow[], stillRefundableBase: number): Claims['cases'] {
  const fx = number(claims.order.fxRateToBase) || 1
  const sold = rows.filter((row) => row.lineKind !== 'discount')
  const found = new Set<string>()
  const foreignOf = (row: BesideRow) => row.totalForeign ?? row.totalBase * fx
  for (const [lineId, line] of claims.orderLines) {
    const mine = sold.filter((row) => row.lineId === lineId && row.lineKind !== 'shipping')
    if (mine.length === 0) continue
    const before = claims.prior.filter((row) => row.salesOrderLineId === lineId && row.lineKind !== 'shipping')
    const claimants = claims.cases.filter((entry) => entry.units.some((unit) => unit.salesOrderLineId === lineId) || entry.owedAmounts.some((amount) => amount.salesOrderLineId === lineId))
    const kitUnits = (route?: string) => orderUnitsOf(claimants.flatMap((entry) => entry.units)
      .filter((unit) => unit.salesOrderLineId === lineId && (!route || unit.route === route)), claims.sent.get(lineId)?.requirements)
    const claimedUnits = kitUnits()
    const claimedMoney = claimants.flatMap((entry) => entry.units).filter((unit) => unit.salesOrderLineId === lineId).reduce((sum, unit) => sum + unit.money, 0)
      + claimants.flatMap((entry) => entry.owedAmounts).filter((amount) => amount.salesOrderLineId === lineId).reduce((sum, amount) => sum + number(amount.agreedNet), 0)
    const units = mine.reduce((sum, row) => sum + row.qty, 0)
    const money = mine.reduce((sum, row) => sum + foreignOf(row), 0)
    const freeUnits = number(line.qty) - before.reduce((sum, row) => sum + (number(row.qty) || paidUnitsOf(row)), 0) - claimedUnits
    const freeMoney = number(line.totalForeign) - before.reduce((sum, row) => sum + number(row.totalForeign), 0) - claimedMoney
    // A "do not send" claims units still to send, a "comes back" sent ones: a refund takes one kind or the other.
    const shipped = number(claims.sent.get(lineId)?.shipped)
    const claimedOf = (route: string) => kitUnits(route)
    const unsentPart = mine.reduce((sum, row) => sum + Math.min(row.qty, row.bookedUnshippedQty), 0)
    const unsentFree = number(line.qty) - shipped - before.reduce((sum, row) => sum + number(row.bookedUnshippedQty), 0) - claimedOf('CANCEL')
    const takesClaimed = (claimedOf('CANCEL') > 0 && unsentPart > unsentFree + 1e-9)
      || (claimedOf('RETURN') > 0 && units - unsentPart > shipped - before.reduce((sum, row) => sum + Math.max(0, number(row.qty) - number(row.bookedUnshippedQty)), 0) - claimedOf('RETURN') + 1e-9)
    if (takesClaimed || (units > 0 && units > freeUnits + 1e-9) || (money > 0 && money > freeMoney + 0.005)) for (const entry of claimants) found.add(entry.id)
  }
  const shipping = sold.filter((row) => row.lineKind === 'shipping').reduce((sum, row) => sum + foreignOf(row), 0)
  if (shipping > 0) {
    const claimants = claims.cases.filter((entry) => entry.owedAmounts.some((amount) => amount.kind === 'SHIPPING'))
    const claimed = claimants.flatMap((entry) => entry.owedAmounts).filter((amount) => amount.kind === 'SHIPPING').reduce((sum, amount) => sum + number(amount.agreedNet), 0)
    const paid = claims.prior.filter((row) => row.lineKind === 'shipping').reduce((sum, row) => sum + number(row.totalForeign), 0)
    if (shipping > number(claims.order.shippingForeign) - paid - claimed + 0.005) for (const entry of claimants) found.add(entry.id)
  }
  // The order as a whole: what is left must still cover what the cases owe.
  // Here the refund is net of the order discount (its discount row), so the claims are too.
  const share = paidShare(claims, refundLimits(claims.order, []).netOrderTotal)
  const claimedAll = claims.cases.reduce((sum, entry) => sum + entry.units.reduce((s, unit) => s + unit.money * (unit.discountable ? share : 1), 0) + entry.owedAmounts.reduce((s, amount) => s + number(amount.agreedNet), 0), 0)
  const total = rows.reduce((sum, row) => sum + row.totalBase, 0)
  if (claimedAll > 0 && total > stillRefundableBase - claimedAll / fx + 0.005) {
    for (const entry of claims.cases) if (entry.units.length > 0 || entry.owedAmounts.length > 0) found.add(entry.id)
  }
  return claims.cases.filter((entry) => found.has(entry.id))
}

/** An operator's refund of the order: a plain sentence when it would pay what a return case already owes, else null. */
export async function operatorRefundBesideCases(tx: Tx, orderId: string, rows: readonly BesideRow[], stillRefundableBase: number): Promise<string | null> {
  // With the switch off an undecided case holds nothing back from a refund.
  const claims = await readClaims(tx, orderId, { undecided: await readReturnCasesEnabled(tx) })
  if (!claims) return null
  const hit = overlaps(claims, rows, stillRefundableBase)
  if (hit.length === 0) return null
  const what = hit.some((entry) => entry.decidedAt === null)
    ? 'Approve the case and refund from it, or reject it, or refund less here.'
    : 'Refund them from the case, or refund less here.'
  return `Return case ${hit.map((entry) => entry.number).join(', ')} already claims some of these units or this money. ${what}`
}

/**
 * THE CASES OF AN ORDER NEVER CLAIM MORE MONEY THAN THE ORDER HAS LEFT: item lines, fees, goodwill and shipping of all open
 * cases, on top of every refund made. Asked after a case was written, inside the same transaction and under the order lock;
 * a refusal takes the write back. Only what `caseId` itself claims can refuse it. A withdrawal the customer filed after
 * it and nobody has decided does not count against it.
 */
export async function assertCasesWithinOrderMoney(tx: Tx, orderId: string, caseId: string): Promise<void> {
  const claims = await readClaims(tx, orderId, { undecided: true, own: caseId })
  const mine = claims?.cases.find((entry) => entry.id === caseId)
  if (!claims || !mine) return
  const counted = claims.cases.filter((entry) => entry.id === caseId || !(entry.decidedAt === null && entry.kind === 'WITHDRAWAL'
    && (entry.createdAt.getTime() - mine.createdAt.getTime() || entry.id.localeCompare(mine.id)) > 0))
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: { currency: true, totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true, refunds: { where: { deletedAt: null }, select: { totalBase: true, totalsBasis: true } } },
  })
  const limits = refundLimits(order, order.refunds)
  const fx = number(claims.order.fxRateToBase) || 1
  const units = (entry: Claims['cases'][number]) => entry.units
  const items = counted.flatMap(units)
  const amounts = counted.flatMap((entry) => entry.owedAmounts)
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)
  const refuse = (what: string): never => {
    const others = counted.filter((entry) => entry.id !== caseId && (entry.units.length > 0 || entry.owedAmounts.length > 0))
    const also = others.length > 0 ? ` Return case ${others.map((entry) => entry.number).join(', ')} already claims part of it: refund from that case, or reject or withdraw it, or claim less here.` : ' Claim less.'
    throw new ReturnCaseError('not_available', `${what}${also}`)
  }
  const shown = (value: number) => `${Math.max(0, value).toFixed(2)} ${order.currency} without VAT`
  // An item at its own price is only ever paid as far as money is left (case-refund.ts), so it cannot claim too much on its
  // own: units whose money already went back are still cancelled, for 0. Money somebody STATED (an agreed amount, goodwill,
  // a fee, shipping) must fit beside the items.
  const exceeds = (stated: number, listed: number, left: number) => stated > 0 && stated + Math.min(listed, Math.max(0, left)) > left + 0.02
  const touched = new Set([...units(mine).map((unit) => unit.salesOrderLineId), ...mine.owedAmounts.flatMap((amount) => (amount.salesOrderLineId ? [amount.salesOrderLineId] : []))])
  if (touched.size === 0 && mine.owedAmounts.length === 0) return
  for (const lineId of touched) {
    const line = claims.orderLines.get(lineId)
    if (!line) continue
    const left = number(line.totalForeign) - sum(claims.prior.filter((row) => row.salesOrderLineId === lineId && row.lineKind !== 'shipping').map((row) => number(row.totalForeign)))
    const onLine = items.filter((unit) => unit.salesOrderLineId === lineId)
    const stated = sum(onLine.filter((unit) => !unit.discountable).map((unit) => unit.money))
      + sum(amounts.filter((amount) => amount.salesOrderLineId === lineId).map((amount) => number(amount.agreedNet)))
    if (exceeds(stated, sum(onLine.filter((unit) => unit.discountable).map((unit) => unit.money)), left)) refuse(`Only ${shown(left)} is left to refund for one of the items or fees of this case.`)
  }
  // Shipping is never paid beyond what is left of it (case-refund.ts), so the cases together may not claim more of it.
  const shippingLeft = Math.max(0, number(claims.order.shippingForeign) - sum(claims.prior.filter((row) => row.lineKind === 'shipping').map((row) => number(row.totalForeign))))
  const shippingClaimed = sum(amounts.filter((amount) => amount.kind === 'SHIPPING').map((amount) => number(amount.agreedNet)))
  const myShipping = sum(mine.owedAmounts.filter((amount) => amount.kind === 'SHIPPING').map((amount) => number(amount.agreedNet)))
  // One case's claim above the shipping is capped when it is paid; it is another case that would end with nothing.
  if (myShipping > 0 && shippingClaimed > myShipping && shippingClaimed > shippingLeft + 0.02) refuse(`Only ${shown(shippingLeft - (shippingClaimed - myShipping))} of the shipping is left to claim on this order.`)
  const shipping = Math.min(shippingLeft, shippingClaimed)
  // Stated money is what is paid; a listed price is not.
  const share = paidShare(claims, limits.netOrderTotal)
  const stated = sum(items.filter((unit) => !unit.discountable).map((unit) => unit.money)) + shipping + sum(amounts.filter((amount) => amount.kind !== 'SHIPPING').map((amount) => number(amount.agreedNet)))
  const left = limits.stillRefundable * fx
  const listed = sum(items.filter((unit) => unit.discountable).map((unit) => unit.money)) * share
  // What the items of the order still have. Item money can only be paid out of it, beside what is stated of it.
  const itemsLeft = limits.netOrderTotal * fx - number(claims.order.shippingForeign) - sum(claims.prior.filter((row) => row.lineKind !== 'shipping').map((row) => number(row.totalForeign)))
  const itemsRoom = Math.max(0, itemsLeft - (stated - shipping))
  if (exceeds(stated, Math.min(listed, itemsRoom), left)) refuse(`Only ${shown(left)} is left to refund on this order.`)
  // Goodwill, fees and units are all paid out of what the ITEMS were paid; the shipping's money is not theirs.
  if (units(mine).length > 0 || mine.owedAmounts.some((amount) => amount.kind !== 'SHIPPING')) {
    if (exceeds(stated - shipping, listed, itemsLeft)) refuse(`Only ${shown(itemsLeft)} is left to refund on the items of this order.`)
  }
}

/**
 * The money of each order line, at the lines' own figures (before any order discount; `moneyPart` takes a unit's price down to what
 * was paid for it), that the OTHER open cases of the order claim: their
 * units and the amounts they put on that line. Goodwill for no item in particular is paid from what is left beside it.
 */
export async function claimedByOtherCases(tx: Tx, orderId: string, caseId: string, moneyPart: (lineId: string) => number = () => 1): Promise<Map<string, number>> {
  return claimedBy(tx, orderId, (id) => id !== caseId, { amounts: true, moneyPart })
}

/** The money of each order line that this case's own units still wait for: those not paid yet, at the lines' own figures. */
export async function claimedByOwnCase(tx: Tx, orderId: string, caseId: string, moneyPart: (lineId: string) => number = () => 1): Promise<Map<string, number>> {
  return claimedBy(tx, orderId, (id) => id === caseId, { amounts: false, moneyPart })
}

async function claimedBy(tx: Tx, orderId: string, wanted: (caseId: string) => boolean, options: { amounts: boolean; moneyPart: (lineId: string) => number }): Promise<Map<string, number>> {
  const claimed = new Map<string, number>()
  const claims = await readClaims(tx, orderId, { undecided: true })
  const add = (lineId: string, money: number) => claimed.set(lineId, (claimed.get(lineId) ?? 0) + money)
  for (const entry of claims?.cases ?? []) {
    if (!wanted(entry.id)) continue
    for (const unit of entry.units) add(unit.salesOrderLineId, unit.money * (unit.discountable ? options.moneyPart(unit.salesOrderLineId) : 1))
    for (const amount of entry.owedAmounts.filter((owed) => options.amounts || owed.rest)) if (amount.salesOrderLineId) add(amount.salesOrderLineId, number(amount.agreedNet))
  }
  return claimed
}

/**
 * Cases that asked for this very amount and then withdrew the request: a shop refund of it is probably the payment of that request, made
 * anyway, so the case is asked even where nothing it claims is eaten into. Nothing is linked to the withdrawn refund.
 */
async function casesWithSuchAWithdrawnRequest(tx: Tx, params: { orderId: string; refundId: string; lines: ReadonlyArray<BesideRow> }, fx: number): Promise<Set<string>> {
  const made = await tx.salesOrderRefund.findUnique({ where: { id: params.refundId }, select: { externalRefundId: true } })
  if (made?.externalRefundId == null) return new Set()
  const net = params.lines.reduce((sum, row) => sum + (row.totalForeign ?? row.totalBase * fx), 0)
  // soft-delete exception: only the withdrawn requests are wanted here.
  const withdrawn = await tx.salesOrderRefund.findMany({ where: { orderId: params.orderId, returnCaseId: { not: null }, deletedAt: { not: null } }, select: { returnCaseId: true, totalForeign: true } })
  return new Set(withdrawn.filter((row) => Math.abs(number(row.totalForeign) - net) < 0.005).map((row) => row.returnCaseId!))
}

/** A refund that has already happened was recorded: mark what it covered on the cases, and ask where it took what they claim. */
export async function recordRefundBesideCases(
  tx: Tx,
  params: { orderId: string; refundId: string; lines: ReadonlyArray<BesideRow & { id: string }>; stillRefundableBase: number },
): Promise<void> {
  const claims = await readClaims(tx, params.orderId, { exceptRefundId: params.refundId })
  if (!claims) return
  const fx = number(claims.order.fxRateToBase) || 1
  const overlapping = overlaps(claims, params.lines, params.stillRefundableBase)
  const late = await casesWithSuchAWithdrawnRequest(tx, params, fx)
  const hit = claims.cases.filter((entry) => overlapping.includes(entry) || late.has(entry.id))
  if (hit.length === 0) return
  const units = hit.flatMap((entry) => entry.units)
  const cover: CaseCover[] = []
  for (const row of params.lines) {
    if (!row.lineId || !(row.qty > 0) || row.lineKind === 'shipping') continue
    // Units never sent answer a "do not send"; sent units answer a "comes back".
    const unsent = Math.min(Math.max(row.bookedUnshippedQty, 0), row.qty)
    for (const [route, portion] of [['CANCEL', unsent], ['RETURN', row.qty - unsent]] as const) {
      let left = portion
      for (const unit of units) {
        if (!(left > 1e-9)) break
        if (unit.salesOrderLineId !== row.lineId || unit.route !== route || !(unit.units > 0)) continue
        const take = Math.min(left, unit.units)
        left -= take
        unit.units -= take
        // A row that one claim takes whole is marked as that case's; anything else is recorded on the refund.
        if (take === row.qty) {
          await tx.salesOrderRefundLine.update({ where: { id: row.id }, data: { returnCaseLineId: unit.caseLineId, ...(route === 'RETURN' ? { paidForQty: row.qty } : {}) } })
        } else {
          const foreign = ((row.totalForeign ?? row.totalBase * fx) * take) / row.qty
          cover.push({ caseLineId: unit.caseLineId, salesOrderLineId: row.lineId, route, qty: String(take), foreign: foreign.toFixed(4) })
        }
      }
    }
  }
  if (cover.length > 0) await tx.salesOrderRefund.update({ where: { id: params.refundId }, data: { returnCaseCover: cover } })
  for (const entry of hit) {
    if (!entry.openQuestion) await tx.returnCase.update({ where: { id: entry.id }, data: { openQuestion: REFUNDED_OUTSIDE_QUESTION } })
    await restageReturnCase(tx, entry.id, { code: REFUNDED_OUTSIDE_QUESTION, now: new Date(), data: { refundId: params.refundId } })
  }
}
