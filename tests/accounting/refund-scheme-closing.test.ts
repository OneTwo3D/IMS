import assert from 'node:assert/strict'
import test from 'node:test'

import { refundTaxAndTotal, schemeRefundToleranceMinorUnits } from '@/lib/domain/accounting/eu-vat-credit-note'
import { toDecimal } from '@/lib/domain/math/decimal'
import { schemeClosingGross, type SchemePriorRefund } from '@/lib/domain/sales/refund-scheme-closing'

/**
 * THE CREDIT NOTES OF A SCHEME ORDER ADD UP TO ITS INVOICE, swept over many orders and splits. Pure: the order is invoiced as the shop totals it
 * (VAT rounded line by line), each part refund's own figure is its lines' unrounded total with VAT rounded once (as the writer freezes it), the
 * refund taking the last goes through `schemeClosingGross`, and every frozen figure must pass the credit note's own check. The writer itself is
 * covered in tests/db/refund-scheme-closing.test.ts.
 */
const c = (cents: number) => cents / 100

/** A seeded generator, so a failure is reproducible. */
function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state * 48271) % 2147483647
    return state % below
  }
}

type Line = { netCents: number; qty: number; rate: number }
type Unit = { netCents: number; rate: number; line: number }

function buildOrder(next: (below: number) => number) {
  const rates = [0.19, 0.2, 0.21, 0.25, 0.077]
  const oneRate = rates[next(rates.length)]!
  const lines: Line[] = Array.from({ length: 1 + next(5) }, () => {
    const qty = 1 + next(3)
    return { qty, netCents: qty * (50 + next(4000)), rate: next(4) === 0 ? rates[next(rates.length)]! : oneRate }
  })
  const shippingCents = next(2) === 0 ? 0 : 100 + next(1500)
  const netCents = lines.reduce((s, l) => s + l.netCents, 0) + shippingCents
  const taxCents = lines.reduce((s, l) => s + Math.round(l.netCents * l.rate + 1e-9), 0) + Math.round(shippingCents * oneRate + 1e-9)
  // An order discount (at the order's rate), and a total the shop rounded a penny away from its parts (the invoice's rounding line).
  const discountCents = lines.every((l) => l.rate === oneRate) && next(3) === 0 ? 1 + next(Math.floor(lines[0]!.netCents / 2)) : 0
  const discountTaxCents = Math.round(discountCents * oneRate + 1e-9)
  const roundingCents = next(3) === 0 ? next(3) - 1 : 0
  const order = {
    currency: next(2) === 0 ? 'GBP' : 'EUR', fxRateToBase: 1, totalForeign: c(netCents + taxCents - discountCents - discountTaxCents + roundingCents), taxForeign: c(taxCents - discountTaxCents), shippingForeign: c(shippingCents), discountAmount: c(discountCents), discountTaxSplit: null,
    taxRatePercent: oneRate, pricesIncludeVat: false, storeCreditForeign: 0, storeCreditAssessment: null,
    lines: lines.map((l) => ({ totalForeign: c(l.netCents), taxForeign: c(Math.round(l.netCents * l.rate + 1e-9)) })),
  }
  const units: Unit[] = lines.flatMap((l, line) => Array.from({ length: l.qty }, () => ({ netCents: l.netCents / l.qty, rate: l.rate, line })))
  if (shippingCents > 0) units.push({ netCents: shippingCents, rate: oneRate, line: -1 })
  // The discount goes back with the units, split over them: the refunds share it to the penny.
  if (discountCents > 0) {
    const first = Math.floor(discountCents / 2)
    units.splice(1, 0, { netCents: -first, rate: oneRate, line: -2 })
    units.push({ netCents: -(discountCents - first), rate: oneRate, line: -2 })
  }
  return { order, units, totalCents: netCents + taxCents - discountCents - discountTaxCents + roundingCents }
}

const split = (next: (below: number) => number, units: Unit[], parts: number): Unit[][] => {
  const out: Unit[][] = Array.from({ length: parts }, () => [])
  units.forEach((unit, index) => out[index < parts ? index : next(parts)]!.push(unit))
  return out
}

const refundLines = (units: Unit[]) => [...new Set(units.map((u) => u.line))].map((line) => {
  const mine = units.filter((u) => u.line === line)
  return { qty: line < 0 ? 0 : mine.length, totalForeign: c(mine.reduce((s, u) => s + u.netCents, 0)), rate: mine[0]!.rate }
})

const ownGross = (lines: ReturnType<typeof refundLines>) => Math.round(lines.reduce((s, l) => s + l.totalForeign * 100 * (1 + l.rate), 0) + 1e-7) / 100

function accepted(order: { lines: unknown[]; currency: string }, lines: ReturnType<typeof refundLines>, gross: number) {
  const net = lines.reduce((s, l) => s.plus(l.totalForeign), toDecimal(0))
  const pricedTax = lines.reduce((s, l) => s.plus(toDecimal(l.totalForeign).times(l.rate)), toDecimal(0))
  return refundTaxAndTotal({ net, pricedTax, rawGross: net.plus(pricedTax), statedGross: toDecimal(gross), currency: order.currency, toleranceMinorUnits: schemeRefundToleranceMinorUnits({ refundLines: lines.length, orderLines: order.lines.length, manualRefund: true }) }).ok
}

test('2 and 3 part refunds of 4000 scheme orders add up to the invoice exactly', () => {
  const next = random(20270102)
  let offBefore = 0
  let offDown = 0
  let checked = 0
  for (let n = 0; n < 4000; n += 1) {
    const { order, units, totalCents } = buildOrder(next)
    const parts = Math.min(units.length, 2 + next(2))
    const priors: SchemePriorRefund[] = []
    let ownSum = 0
    let sum = 0
    const splitUp = split(next, units, parts)
    // A refund cannot be of a discount alone.
    if (splitUp.some((part) => part.reduce((s, u) => s + u.netCents, 0) <= 0)) continue
    checked += 1
    for (const [index, part] of splitUp.entries()) {
      const lines = refundLines(part)
      const own = ownGross(lines)
      ownSum += Math.round(own * 100)
      const closing = schemeClosingGross({ order, priors, own: { gross: own, manualRefund: true, lines } })
      if (closing) assert.equal(index, parts - 1, `order ${n}: only the refund taking the last is adjusted`)
      const gross = closing?.grossForeign ?? own
      assert.ok(accepted(order, lines, gross), `order ${n}: the credit note accepts ${gross}`)
      sum += Math.round(gross * 100)
      priors.push({ totalForeign: lines.reduce((s, l) => s + l.totalForeign, 0), totalsBasis: 'NET', statedGrossForeign: gross, parts: lines.length })
    }
    assert.equal(sum, totalCents, `order ${n}: ${JSON.stringify(order)}`)
    if (ownSum > totalCents) offDown += 1
    if (ownSum !== totalCents) offBefore += 1
  }
  assert.ok(checked > 3000, `${checked}`)
  // The sweep does exercise the fault, in both directions.
  assert.ok(offBefore > 500 && offDown > 100 && offBefore - offDown > 100, `${offBefore} ${offDown}`)
})

const L = (totalForeign: number, qty = 1, rate = 0.2) => ({ qty, totalForeign, rate })
const ORDER = {
  currency: 'GBP', fxRateToBase: 1, totalForeign: 34.37, taxForeign: 5.73, shippingForeign: 0, discountAmount: 0, discountTaxSplit: null, taxRatePercent: 0.2,
  pricesIncludeVat: false, storeCreditForeign: 0, storeCreditAssessment: null, lines: [{ totalForeign: 28.64, taxForeign: 5.73 }],
}
const PRIOR: SchemePriorRefund = { totalForeign: 14.32, totalsBasis: 'NET', statedGrossForeign: 17.18, parts: 1 }
const own = { gross: 17.18, manualRefund: true, lines: [L(14.32)] }

test('the last half of the order takes what is left', () => {
  assert.deepEqual(schemeClosingGross({ order: ORDER, priors: [PRIOR], own }), { grossForeign: 17.19, adjustmentForeign: 0.01 })
})

test('nothing is taken up where what is left is not a matter of rounding, or cannot be told', () => {
  const none = (input: Partial<Parameters<typeof schemeClosingGross>[0]>) => assert.equal(schemeClosingGross({ order: ORDER, priors: [PRIOR], own, ...input }), null)
  // An earlier refund was paid a figure far from its lines (10.00 on 14.32): the difference is real and stays.
  none({ priors: [{ ...PRIOR, statedGrossForeign: 10 }] })
  // Three pennies where two lines can round by two at most.
  none({ priors: [{ ...PRIOR, statedGrossForeign: 17.16 }] })
  // An earlier refund states no figure, or is on an unknown basis.
  none({ priors: [{ ...PRIOR, statedGrossForeign: null }] })
  none({ priors: [{ ...PRIOR, totalsBasis: null }] })
  // Net is still left to refund: a goodwill amount, or one unit of two.
  none({ priors: [], own: { gross: 12, manualRefund: true, lines: [L(10, 0)] } })
  none({ priors: [], own })
  // A goodwill amount with its own VAT that does take the last is closed like any other.
  assert.equal(schemeClosingGross({ order: ORDER, priors: [PRIOR], own: { gross: 17.18, manualRefund: true, lines: [L(14.32, 0)] } })?.grossForeign, 17.19)
  // A refund bearing no VAT never gets a VAT line from a penny.
  none({ own: { gross: 14.32, manualRefund: true, lines: [L(14.32, 1, 0)] } })
})

test('the rounding line the invoice carried is part of what the last refund gives back', () => {
  // The total holds a penny above its lines and VAT (28.65 net by the total, 28.64 by the line).
  const order = { ...ORDER, totalForeign: 34.38 }
  assert.deepEqual(schemeClosingGross({ order, priors: [PRIOR], own }), { grossForeign: 17.2, adjustmentForeign: 0.02 })
})

/** Refunds of the parts in the order given, as the writer freezes them; returns the frozen figures in cents. */
function refundAll(order: ReturnType<typeof buildOrder>['order'], parts: Unit[][], cardIds: ReadonlyMap<number, { id: string; totalForeign: number }>) {
  const priors: SchemePriorRefund[] = []
  return parts.map((part) => {
    const lines = refundLines(part)
    const ids = [...new Set(part.map((u) => u.line))].map((line) => cardIds.get(line)?.id ?? null)
    const own = ownGross(lines)
    const closing = schemeClosingGross({ order, priors, noVatLines: [...cardIds.values()], own: { gross: own, manualRefund: true, lines: lines.map((l, i) => ({ ...l, lineId: ids[i] })) } })
    const gross = closing?.grossForeign ?? own
    assert.ok(accepted(order, lines, gross), `the credit note accepts ${gross}`)
    priors.push({ totalForeign: lines.reduce((s, l) => s + l.totalForeign, 0), totalsBasis: 'NET', statedGrossForeign: gross, parts: lines.length, lines: lines.map((l, i) => ({ salesOrderLineId: ids[i]!, totalForeign: l.totalForeign })) })
    return Math.round(gross * 100)
  })
}

test('scheme orders with gift cards add up to the invoice, wherever the cards come in the sequence', () => {
  const next = random(20270103)
  let checked = 0
  let setAside = 0
  for (let n = 0; n < 4000; n += 1) {
    const built = buildOrder(next)
    if (built.order.discountAmount > 0) continue
    // One or two cards, each a line of its own with no VAT.
    const cards = new Map(Array.from({ length: 1 + next(2) }, (_, i) => [100 + i, { id: `card-${i}`, totalForeign: c(500 * (1 + next(10))) }] as const))
    const cardCents = [...cards.values()].reduce((s, card) => s + Math.round(card.totalForeign * 100), 0)
    const order = {
      ...built.order,
      totalForeign: c(built.totalCents + cardCents),
      lines: [...built.order.lines, ...[...cards.values()].map((card) => ({ totalForeign: card.totalForeign, taxForeign: 0 }))],
    }
    const goods = split(next, built.units, Math.min(built.units.length, 1 + next(3)))
    const parts: Unit[][] = [...goods]
    for (const [line, card] of cards) parts.splice(next(parts.length + 1), 0, [{ netCents: Math.round(card.totalForeign * 100), rate: 0, line }])
    checked += 1
    const grosses = refundAll(order, parts, cards)
    assert.equal(grosses.reduce((s, g) => s + g, 0), built.totalCents + cardCents, `order ${n}: ${grosses.join(' + ')} ${JSON.stringify(order)}`)
    for (const [line, card] of cards) assert.equal(grosses[parts.findIndex((part) => part[0]!.line === line)], Math.round(card.totalForeign * 100), `order ${n}: a card goes back at its price`)
    if (parts.at(-1)![0]!.line >= 100 && grosses.reduce((s, g) => s + g, 0) !== parts.reduce((s, part) => s + Math.round(ownGross(refundLines(part)) * 100), 0)) setAside += 1
  }
  assert.ok(checked > 2000, `${checked}`)
  assert.ok(setAside > 100, `${setAside}: the sweep exercises cards refunded last on orders that would otherwise miss`)
})

const CARD_ORDER = {
  ...ORDER, currency: 'EUR', totalForeign: 54.86, taxForeign: 4.77, shippingForeign: 5.03, taxRatePercent: 0.19,
  lines: [{ totalForeign: 10.03, taxForeign: 1.91 }, { totalForeign: 10.03, taxForeign: 1.91 }, { totalForeign: 25, taxForeign: 0 }],
}
const GOODS: SchemePriorRefund = { totalForeign: 10.03, totalsBasis: 'NET', statedGrossForeign: 11.94, parts: 1 }
const shippingLast = { order: CARD_ORDER, priors: [GOODS, GOODS], noVatLines: [{ id: 'card', totalForeign: 25 }], own: { gross: 5.99, manualRefund: true, lines: [L(5.03, 0, 0.19)] } }

test('a card still to be refunded is set aside for the refund that takes the last of the rest', () => {
  assert.deepEqual(schemeClosingGross(shippingLast), { grossForeign: 5.98, adjustmentForeign: -0.01 })
  // Not on a discounted order, and not where nothing names the card.
  assert.equal(schemeClosingGross({ ...shippingLast, order: { ...CARD_ORDER, discountAmount: 1 } }), null)
  assert.equal(schemeClosingGross({ ...shippingLast, noVatLines: [] }), null)
})
