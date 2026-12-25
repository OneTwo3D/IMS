import assert from 'node:assert/strict'
import test from 'node:test'

import { partialRemovalCreditReason, planRemovalCreditNoteLines } from '@/lib/domain/accounting/partial-payment-removal-credit-note'

/**
 * o3d-hqvrp.395 (owner decision): a partial payment removal is a credit note for the removed amount, VAT apportioned pro rata, deferred revenue unwound the same way.
 * The pure planner is exercised here; the posting itself runs through the ordinary refund path behind the outbound hold, and the whole feature is behind the
 * setting `xero_partial_payment_removal_credit_note_enabled` (off by default). Nothing here reaches a network, a database or Xero.
 */
const net = (lines: Array<{ totalBase: number }>) => lines.reduce((s, l) => s + l.totalBase, 0)

test('the removed amount is spread pro rata: the credit is the same fraction of every part, so each keeps its own VAT share', () => {
  // order: goods 80 + 20 net, shipping 10 net, 20% VAT: net 110, gross 132. 33 of the 132 was removed: a quarter.
  const plan = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p1', description: 'A', totalBase: 80 }, { lineId: 'b', productId: 'p2', description: 'B', totalBase: 20 }],
    shippingBase: 10, orderNetTotalBase: 110, orderDiscountBase: 0, totalForeign: 132, removedForeign: 33,
  })
  assert.equal(plan.ok, true)
  if (!plan.ok) return
  assert.equal(plan.ratio.toNumber(), 0.25)
  assert.deepEqual(plan.lines.map((l) => [l.lineId ?? null, l.lineKind, l.qty, l.totalBase]), [['a', 'sale', 0, 20], ['b', 'sale', 0, 5], [null, 'shipping', 0, 2.5]])
  assert.equal(net(plan.lines), 27.5, 'net credit = a quarter of the order net')
  assert.equal(net(plan.lines) * 1.2, 33, 'with the 20% VAT each part carries, the credit is exactly the removed amount')
})

/** The gross a credit note comes to when each line is taxed at its own rate (the discount line at the order default rate), as Xero does: per line, rounded to the penny once in total. */
const gross = (lines: Array<{ totalBase: number; lineId?: string | null; lineKind?: string }>, rateOf: (l: { lineId?: string | null; lineKind?: string }) => number) =>
  lines.reduce((s, l) => s + l.totalBase * (1 + rateOf(l)), 0)

test('an order-level discount is mirrored as its own negative line, so the credit is the removed fraction of every part', () => {
  // goods 100 + shipping 0, discount 20 (net total 80), VAT 16: gross 96; 48 removed = half.
  const plan = planRemovalCreditNoteLines({ lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 100 }], shippingBase: 0, orderNetTotalBase: 80, orderDiscountBase: 20, totalForeign: 96, removedForeign: 48 })
  assert.equal(plan.ok && net(plan.lines), 40)
  assert.deepEqual(plan.ok && plan.lines.map((l) => [l.lineKind, l.totalBase]), [['sale', 50], ['discount', -10]])
})

test('mixed-rate order with a discount: removing 80 credits EXACTLY 80 (the discount line carries the order default rate)', () => {
  // A 100 @20%, B 100 @0%, discount 50 @20% (the order default): net 150, VAT 10, total 160. Spreading the discount over the pre-discount nets
  // (the old plan) gave 37.5 + 37.5 and a credit note of 82.5 against 80 removed.
  const plan = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p1', description: 'A', totalBase: 100 }, { lineId: 'b', productId: 'p2', description: 'B', totalBase: 100 }],
    shippingBase: 0, orderNetTotalBase: 150, orderDiscountBase: 50, totalForeign: 160, removedForeign: 80,
  })
  assert.equal(plan.ok, true)
  if (!plan.ok) return
  assert.equal(plan.discountBase.toNumber(), 50)
  assert.deepEqual(plan.lines.map((l) => [l.lineId ?? null, l.lineKind, l.totalBase]), [['a', 'sale', 50], ['b', 'sale', 50], [null, 'discount', -25]])
  const rate = (l: { lineId?: string | null; lineKind?: string }) => (l.lineId === 'b' ? 0 : 0.2)
  assert.equal(Math.round(gross(plan.lines, rate) * 100) / 100, 80, 'the credit note\'s gross equals the removed amount')
})

test('single-rate order with shipping: the credit note gross equals the removed amount', () => {
  const plan = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p1', description: 'A', totalBase: 80 }, { lineId: 'b', productId: 'p2', description: 'B', totalBase: 20 }],
    shippingBase: 10, orderNetTotalBase: 110, orderDiscountBase: 0, totalForeign: 132, removedForeign: 33,
  })
  assert.equal(plan.ok, true)
  if (plan.ok) assert.equal(Math.round(gross(plan.lines, () => 0.2) * 100) / 100, 33)
})

test('rounding residue lands on the largest part so the credit net is exact', () => {
  const plan = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 33.3333 }, { lineId: 'b', productId: 'q', description: 'B', totalBase: 33.3333 }, { lineId: 'c', productId: 'r', description: 'C', totalBase: 33.3334 }],
    shippingBase: 0, orderNetTotalBase: 100, orderDiscountBase: 0, totalForeign: 120, removedForeign: 40,
  })
  assert.equal(plan.ok, true)
  if (plan.ok) assert.equal(Math.round(net(plan.lines) * 10000) / 10000, 33.3333)
})

test('the discount is the order\'s stored figure, not inferred: figures that do not add up are refused, never credited to the largest line', () => {
  const base = { lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 100 }], shippingBase: 0, totalForeign: 120, removedForeign: 60 }
  // a fee or surcharge makes the net total larger than the lines: the old plan credited the gap to the largest line
  assert.equal(planRemovalCreditNoteLines({ ...base, orderNetTotalBase: 110, orderDiscountBase: 0 }).ok, false)
  // a discount the order does not state, but the totals imply
  assert.equal(planRemovalCreditNoteLines({ ...base, orderNetTotalBase: 80, orderDiscountBase: 0 }).ok, false)
  // within a minor unit (4dp drift) it is accepted
  assert.equal(planRemovalCreditNoteLines({ ...base, orderNetTotalBase: 99.995, orderDiscountBase: 0 }).ok, true)
})

test('refuses what cannot be apportioned', () => {
  const base = { lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 10 }], shippingBase: 0, orderNetTotalBase: 10, orderDiscountBase: 0, totalForeign: 12 }
  assert.equal(planRemovalCreditNoteLines({ ...base, removedForeign: 0 }).ok, false)
  assert.equal(planRemovalCreditNoteLines({ ...base, removedForeign: 13 }).ok, false, 'more than the order total')
  assert.equal(planRemovalCreditNoteLines({ ...base, totalForeign: 0, removedForeign: 1 }).ok, false)
  assert.equal(planRemovalCreditNoteLines({ ...base, lines: [], removedForeign: 6 }).ok, false)
})

test('a removal equal to the whole order credits every part in full', () => {
  const plan = planRemovalCreditNoteLines({ lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 10 }], shippingBase: 5, orderNetTotalBase: 15, orderDiscountBase: 0, totalForeign: 18, removedForeign: 18 })
  assert.equal(plan.ok && net(plan.lines), 15)
})

test('the credit note reason names the removal, so a retry finds the credit note it already raised', () => {
  assert.match(partialRemovalCreditReason('rec_1'), /rec_1/)
})

test('the credit note gross is checked against the removed amount, per line at its own rate: a mixed-rate order that cannot settle within rounding is refused', () => {
  const ok = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 100, taxRate: 0.2 }, { lineId: 'b', productId: 'q', description: 'B', totalBase: 100, taxRate: 0 }],
    shippingBase: 0, orderNetTotalBase: 200, orderDiscountBase: 0, totalForeign: 220, removedForeign: 110, shippingTaxRate: 0.2, discountTaxRate: 0.2, baseOverForeign: 1,
  })
  assert.equal(ok.ok, true)
  // The same lines but the order's total says VAT of a different size: the gross would not equal the removed amount.
  const off = planRemovalCreditNoteLines({
    lines: [{ lineId: 'a', productId: 'p', description: 'A', totalBase: 100, taxRate: 0.2 }, { lineId: 'b', productId: 'q', description: 'B', totalBase: 100, taxRate: 0 }],
    shippingBase: 0, orderNetTotalBase: 200, orderDiscountBase: 0, totalForeign: 250, removedForeign: 125, shippingTaxRate: 0.2, discountTaxRate: 0.2, baseOverForeign: 1,
  })
  assert.equal(off.ok, false)
})

test('rounding drift is put on the largest line, so the credit note gross equals the removed amount to the penny (no residual left on the invoice)', () => {
  // Ten lines of 33.33 at 20%: each credited at one third rounds to 11.11 net / 13.33 gross; the sum drifts from the removed gross.
  const lines = Array.from({ length: 10 }, (_, i) => ({ lineId: `l${i}`, productId: `p${i}`, description: `L${i}`, totalBase: 33.33 + i * 0.01, taxRate: 0.2 }))
  const net = lines.reduce((s, l) => s + l.totalBase, 0)
  const total = Math.round(net * 1.2 * 100) / 100
  const removed = Math.round((total / 3) * 100) / 100
  const plan = planRemovalCreditNoteLines({ lines, shippingBase: 0, orderNetTotalBase: Math.round(net * 100) / 100, orderDiscountBase: 0, totalForeign: total, removedForeign: removed, shippingTaxRate: 0.2, discountTaxRate: 0.2, baseOverForeign: 1 })
  assert.equal(plan.ok, true)
  if (plan.ok) {
    const grossCents = plan.lines.reduce((s, l) => s + Math.round(l.totalBase * 1.2 * 100), 0)
    assert.ok(Math.abs(grossCents - Math.round(removed * 100)) <= 1, `gross ${grossCents} vs removed ${Math.round(removed * 100)}`)
  }
})

// ---- follow-ups of the review of the credit note path ----

test('M1: a line with NO tax rate is never priced at 0%: the gross check is not run for it, so no drift is moved onto the largest line', () => {
  // A small rate-less line (its share carries 0.10 net) beside a large 20% line: taken as zero-rated, the check would "see" 0.02 missing and push it onto the largest line.
  const base = {
    shippingBase: 0, orderNetTotalBase: 100.5, orderDiscountBase: 0, totalForeign: 120.55, removedForeign: 20.11,
    shippingTaxRate: 0.2, discountTaxRate: 0.2, baseOverForeign: 1,
  }
  const unknown = planRemovalCreditNoteLines({ ...base, lines: [{ lineId: 'big', productId: 'p1', description: 'Big', totalBase: 100, taxRate: 0.2 }, { lineId: 'small', productId: 'p2', description: 'Small', totalBase: 0.5 }] })
  assert.equal(unknown.ok, true)
  const plain = planRemovalCreditNoteLines({ lines: [{ lineId: 'big', productId: 'p1', description: 'Big', totalBase: 100 }, { lineId: 'small', productId: 'p2', description: 'Small', totalBase: 0.5 }], shippingBase: 0, orderNetTotalBase: 100.5, orderDiscountBase: 0, totalForeign: 120.55, removedForeign: 20.11 })
  assert.equal(plain.ok, true)
  if (!unknown.ok || !plain.ok) return
  assert.deepEqual(unknown.lines.map((l) => l.totalBase), plain.lines.map((l) => l.totalBase), 'nothing was moved: the same lines as with no gross check at all')
  // With the rate named (the order default, as the caller passes for a rate-less line) the check runs and prices the line at that rate.
  const priced = planRemovalCreditNoteLines({ ...base, lines: [{ lineId: 'big', productId: 'p1', description: 'Big', totalBase: 100, taxRate: 0.2 }, { lineId: 'small', productId: 'p2', description: 'Small', totalBase: 0.5, taxRate: 0.2 }] })
  assert.equal(priced.ok, true)
})

test('R3 LOW 6: the plan says whether the gross check RAN: skipped for an unpriced line, run when every rate that the credit carries is known (an order with no shipping or discount needs neither rate)', () => {
  const lines = (rate?: number) => [{ lineId: 'a', productId: 'p1', description: 'A', totalBase: 100, ...(rate === undefined ? {} : { taxRate: rate }) }]
  const input = { shippingBase: 0, orderNetTotalBase: 100, orderDiscountBase: 0, totalForeign: 120, removedForeign: 30, baseOverForeign: 1 }
  const unpriced = planRemovalCreditNoteLines({ ...input, lines: lines() })
  assert.equal(unpriced.ok && unpriced.grossCheckRan, false, 'an unpriceable code skips the check, and the plan says so')
  const priced = planRemovalCreditNoteLines({ ...input, lines: lines(0.2) })
  assert.equal(priced.ok && priced.grossCheckRan, true, 'no shipping and no discount: their rates are not needed')
  assert.deepEqual(priced.ok && priced.lines.map((l) => l.totalBase), [25])
  const withShipping = planRemovalCreditNoteLines({ ...input, lines: lines(0.2), shippingBase: 10, orderNetTotalBase: 110, totalForeign: 132, removedForeign: 33 })
  assert.equal(withShipping.ok && withShipping.grossCheckRan, false, 'shipping on the credit with no shipping rate: skipped')
  const withShippingRate = planRemovalCreditNoteLines({ ...input, lines: lines(0.2), shippingBase: 10, orderNetTotalBase: 110, totalForeign: 132, removedForeign: 33, shippingTaxRate: 0.2 })
  assert.equal(withShippingRate.ok && withShippingRate.grossCheckRan, true)
  const noFx = planRemovalCreditNoteLines({ ...input, baseOverForeign: undefined, lines: lines(0.2) })
  assert.equal(noFx.ok && noFx.grossCheckRan, false, 'no usable exchange rate: skipped')
})
