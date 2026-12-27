import assert from 'node:assert/strict'
import test from 'node:test'

import { computeReturnCreditNoteDraft } from '../../../lib/domain/purchasing/return-credit-note.ts'

const bill = (over: Partial<Parameters<typeof computeReturnCreditNoteDraft>[0]['bills'][number]> = {}) => ({
  invoiceId: 'INV1',
  subtotalForeign: 150,
  totalForeign: 180, // 20% VAT
  fxRateToBase: 1,
  alreadyCreditedForeign: 0,
  alreadyReturnCreditedForeign: 0,
  createdAt: 1,
  lines: [{ poLineId: 'L1', qtyBilled: 15, totalForeign: 150 }],
  ...over,
})

test('returns no draft when the PO has no bills', () => {
  assert.deepEqual(
    computeReturnCreditNoteDraft({
      poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
      bills: [],
    }),
    { draft: null, suppressedForeign: 0 },
  )
})

test('returns no draft when nothing is over-billed (kept >= billed)', () => {
  assert.deepEqual(
    computeReturnCreditNoteDraft({
      poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
      bills: [bill()],
    }),
    { draft: null, suppressedForeign: 0 },
  )
})

test('credits the grossed-up value of returned billed goods', () => {
  // billed 15 @ £10 net; received 15, returned 3 → 3 units over-billed = £30 net,
  // grossed up by 180/150 = 1.2 → £36 incl-VAT.
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill()],
  })
  assert.deepEqual(draft, { invoiceId: 'INV1', amountForeign: 36, amountBase: 36, fxRateToBase: 1 })
})

test('a no-VAT bill is credited at the net value (gross-up ratio 1)', () => {
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ subtotalForeign: 150, totalForeign: 150 })],
  })
  assert.deepEqual(draft, { invoiceId: 'INV1', amountForeign: 30, amountBase: 30, fxRateToBase: 1 })
})

test('converts the credit to base currency via the bill fx rate (divides)', () => {
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ fxRateToBase: 1.1 })],
  })
  assert.equal(draft?.amountForeign, 36)
  // Rate 1.1 is foreign units per ONE base unit: base = 36 / 1.1 = 32.7273 (it used to multiply: 39.6).
  console.log(`return credit PRECONDITION: amountForeign=${draft?.amountForeign} rate=1.1 -> amountBase=${draft?.amountBase}`)
  assert.equal(draft?.amountBase, 32.7273)
})

test('nets out prior RETURN credit notes so repeated returns only top up', () => {
  // Cumulative returned now 5 → 5 units over-billed = £50 net → £60 gross.
  // £36 already credited by a prior RETURN → incremental £24.
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 5, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ alreadyCreditedForeign: 36, alreadyReturnCreditedForeign: 36 })],
  })
  assert.equal(draft?.amountForeign, 24)
})

test('returns no draft when the return credit is already fully covered by prior return credits', () => {
  // 3 returned → £36 gross owed, already £36 credited by returns → nothing new.
  assert.deepEqual(
    computeReturnCreditNoteDraft({
      poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
      bills: [bill({ alreadyCreditedForeign: 36, alreadyReturnCreditedForeign: 36 })],
    }),
    { draft: null, suppressedForeign: 0 },
  )
})

test('a MANUAL credit does NOT suppress the return credit (audit-rz6e)', () => {
  // £36 owed for the return; £36 already on the bill but as a MANUAL allowance
  // (alreadyReturnCreditedForeign = 0). The return credit must still be created
  // in full — the bill has capacity (180 - 36 = 144) — and nothing is suppressed.
  const { draft, suppressedForeign } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ alreadyCreditedForeign: 36, alreadyReturnCreditedForeign: 0 })],
  })
  assert.equal(draft?.amountForeign, 36)
  assert.equal(suppressedForeign, 0)
})

test('a MANUAL credit that consumes most capacity caps the draft and reports the suppressed remainder', () => {
  // Whole order returned → £180 gross owed. A £170 MANUAL credit leaves only £10
  // of capacity, so £10 is drafted and £170 is reported suppressed for finance.
  const { draft, suppressedForeign } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 15, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ alreadyCreditedForeign: 170, alreadyReturnCreditedForeign: 0 })],
  })
  assert.equal(draft?.amountForeign, 10)
  assert.equal(suppressedForeign, 170)
})

test('a MANUAL credit that fully consumes capacity suppresses the whole return credit (no draft)', () => {
  // £36 owed for the return but a £180 MANUAL credit already uses the entire bill
  // → no draft, and the full £36 is reported suppressed.
  const { draft, suppressedForeign } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ alreadyCreditedForeign: 180, alreadyReturnCreditedForeign: 0 })],
  })
  assert.equal(draft, null)
  assert.equal(suppressedForeign, 36)
})

test('never credits more than the bill gross (cap), netting prior return credits', () => {
  // Whole order returned → £180 gross owed = the full bill; £170 already credited
  // by returns → only £10 more, never exceeding the bill total.
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 15, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill({ alreadyCreditedForeign: 170, alreadyReturnCreditedForeign: 170 })],
  })
  assert.equal(draft?.amountForeign, 10)
})

test('multi-bill over-billed line falls back to manual (no draft)', () => {
  const older = bill({ invoiceId: 'INV_OLD', createdAt: 1 })
  const newer = bill({ invoiceId: 'INV_NEW', createdAt: 2 })
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    // L1 is billed on BOTH bills (mixed tax/FX can't be split from a PO-level
    // average), so no draft is auto-created — finance handles it manually.
    bills: [older, newer],
  })
  assert.equal(draft, null)
})

test('a second contributing bill on a DIFFERENT line still allows single-bill auto-credit', () => {
  // L1 billed only on INV1 (returned), L2 billed only on INV2 (kept) → only INV1
  // is a contributing (over-billed) bill, so the credit is created against it.
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [
      { poLineId: 'L1', qtyReceived: 15, qtyReturned: 3, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 },
      { poLineId: 'L2', qtyReceived: 10, qtyReturned: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 },
    ],
    bills: [
      bill({ invoiceId: 'INV1', createdAt: 1, lines: [{ poLineId: 'L1', qtyBilled: 15, totalForeign: 150 }] }),
      bill({ invoiceId: 'INV2', createdAt: 2, subtotalForeign: 100, totalForeign: 120, lines: [{ poLineId: 'L2', qtyBilled: 10, totalForeign: 100 }] }),
    ],
  })
  assert.equal(draft?.invoiceId, 'INV1')
  assert.equal(draft?.amountForeign, 36)
})

test('clamps a corrupt qtyReturned > qtyReceived to zero net (no negative credit)', () => {
  const { draft } = computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'L1', qtyReceived: 5, qtyReturned: 99, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
    bills: [bill()],
  })
  // netReceived clamps to 0 → over-billed = 15 units → full bill gross £180.
  assert.equal(draft?.amountForeign, 180)
})

// A bill ahead of receipt: 10 billed at £10 net (£12 gross), 8 received. Only units that went back are owed, never the 2 that never came.
const aheadLine = (poLineId: string, qtyReceived: number, qtyReturned: number) =>
  ({ poLineId, qtyReceived, qtyReturned, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 })
const aheadBill = (over: Parameters<typeof bill>[0] = {}) => bill({ subtotalForeign: 100, totalForeign: 120, lines: [{ poLineId: 'L1', qtyBilled: 10, totalForeign: 100 }], ...over })
const units = (entries: Record<string, number>) => new Map(Object.entries(entries))

test('billed ahead: two returns one after the other are credited £12 each, with their units', () => {
  const first = computeReturnCreditNoteDraft({
    poLines: [aheadLine('L1', 8, 1)], bills: [aheadBill()], coveredUnits: units({}), currentReturnUnits: units({ L1: 1 }),
  })
  assert.equal(first.draft?.amountForeign, 12)
  assert.deepEqual(first.draft?.returnedUnits, { L1: '1' })
  const second = computeReturnCreditNoteDraft({
    poLines: [aheadLine('L1', 8, 2)], bills: [aheadBill({ alreadyCreditedForeign: 12, alreadyReturnCreditedForeign: 12 })],
    coveredUnits: units({ L1: 1 }), knownCreditedUnits: units({ L1: 1 }), currentReturnUnits: units({ L1: 1 }),
  })
  assert.equal(second.draft?.amountForeign, 12)
  assert.deepEqual(second.draft?.returnedUnits, { L1: '1' })
})

test('billed ahead with no units asked for, and with an earlier credit that records none: still only the returned units', () => {
  assert.equal(computeReturnCreditNoteDraft({ poLines: [aheadLine('L1', 8, 1)], bills: [aheadBill()] }).draft?.amountForeign, 12)
  const after = computeReturnCreditNoteDraft({
    poLines: [aheadLine('L1', 8, 2)], bills: [aheadBill({ alreadyCreditedForeign: 12, alreadyReturnCreditedForeign: 12 })],
    coveredUnits: null, currentReturnUnits: units({ L1: 1 }),
  })
  assert.equal(after.draft?.amountForeign, 12)
  assert.equal(after.draft?.returnedUnits, undefined)
})

test('billed ahead on one of two lines of a bill: neither line takes the other line’s credit, by units or in money', () => {
  const lines = [aheadLine('L1', 8, 1), aheadLine('L2', 5, 2)]
  const bills = [aheadBill({
    subtotalForeign: 150, totalForeign: 180, alreadyCreditedForeign: 24, alreadyReturnCreditedForeign: 24,
    lines: [{ poLineId: 'L1', qtyBilled: 10, totalForeign: 100 }, { poLineId: 'L2', qtyBilled: 5, totalForeign: 50 }],
  })]
  const byUnits = computeReturnCreditNoteDraft({
    poLines: lines, bills, coveredUnits: units({ L2: 2 }), knownCreditedUnits: units({ L2: 2 }), currentReturnUnits: units({ L1: 1 }),
  })
  assert.equal(byUnits.draft?.amountForeign, 12)
  assert.deepEqual(byUnits.draft?.returnedUnits, { L1: '1' })
  assert.equal(computeReturnCreditNoteDraft({ poLines: lines, bills, coveredUnits: null, currentReturnUnits: units({ L1: 1 }) }).draft?.amountForeign, 12)
})

test('billed ahead with a hand-entered credit note and an unrecorded return credit: the unit is not credited twice', () => {
  const input = { poLines: [aheadLine('L1', 8, 1)], coveredUnits: null, currentReturnUnits: units({ L1: 1 }), hasHandEnteredCredit: true }
  assert.equal(computeReturnCreditNoteDraft({ ...input, bills: [aheadBill()] }).draft?.amountForeign, 12)
  const again = computeReturnCreditNoteDraft({ ...input, bills: [aheadBill({ alreadyCreditedForeign: 12, alreadyReturnCreditedForeign: 12 })] })
  assert.equal(again.draft, null)
  assert.equal(again.earlierCreditCounted, true)
})

// A bill with more than one VAT rate: the returned units take the VAT of their own line, never the bill's average.
const vatLine = (poLineId: string | null, totalForeign: number, taxRateValue: number, qtyBilled = 10) =>
  ({ poLineId, qtyBilled: poLineId ? qtyBilled : 0, totalForeign, taxRateValue, taxReverseCharge: false })
const vatBill = (lines: ReturnType<typeof vatLine>[], over: Parameters<typeof bill>[0] = {}) => {
  const subtotalForeign = lines.reduce((sum, l) => sum + l.totalForeign, 0)
  const totalForeign = lines.reduce((sum, l) => sum + l.totalForeign + Math.round(l.totalForeign * l.taxRateValue * 100) / 100, 0)
  return bill({ subtotalForeign, totalForeign: Math.round(totalForeign * 100) / 100, lines, ...over })
}
const goodsAndCarriage = () => vatBill([vatLine('L1', 100, 0.2), vatLine(null, 50, 0)])
const drafted = (poLines: ReturnType<typeof aheadLine>[], bills: ReturnType<typeof bill>[], returned: Record<string, number>, covered: Record<string, number> = {}) =>
  computeReturnCreditNoteDraft({
    currency: 'GBP', poLines, bills, coveredUnits: units(covered), knownCreditedUnits: units(covered), currentReturnUnits: units(returned),
  }).draft

test('mixed VAT: goods at 20% with carriage without VAT are credited at 20%', () => {
  assert.equal(drafted([aheadLine('L1', 10, 2)], [goodsAndCarriage()], { L1: 2 })?.amountForeign, 24)
})

test('mixed VAT: of two lines at different rates, the returned one takes its own', () => {
  const lines = () => [vatBill([vatLine('L1', 100, 0.2), vatLine('L2', 100, 0.05)])]
  assert.equal(drafted([aheadLine('L1', 10, 2), aheadLine('L2', 10, 0)], lines(), { L1: 2 })?.amountForeign, 24)
  assert.equal(drafted([aheadLine('L1', 10, 0), aheadLine('L2', 10, 2)], lines(), { L2: 2 })?.amountForeign, 21)
})

test('mixed VAT: the calculation in money takes each line’s own rate too', () => {
  const out = computeReturnCreditNoteDraft({
    currency: 'GBP', poLines: [aheadLine('L1', 10, 2)], bills: [goodsAndCarriage()], coveredUnits: null, currentReturnUnits: units({ L1: 2 }),
  })
  assert.equal(out.draft?.amountForeign, 24)
  assert.equal(out.earlierCreditCounted, undefined)
})

test('mixed VAT: two part returns of one line add up to the line to the penny, never more', () => {
  // 2 units, net 0.04, VAT 0.01: each half is 0.025.
  const bills = (credited = 0) => [vatBill([vatLine('L1', 0.04, 0.2, 2), vatLine(null, 1, 0)], { alreadyCreditedForeign: credited, alreadyReturnCreditedForeign: credited })]
  const first = drafted([aheadLine('L1', 2, 1)], bills(), { L1: 1 })!.amountForeign
  const second = drafted([aheadLine('L1', 2, 2)], bills(first), { L1: 1 }, { L1: 1 })!.amountForeign
  assert.deepEqual([first, second], [0.03, 0.02])
})

test('mixed VAT: an earlier draft at the bill average keeps its amount and does not change what the next units are worth', () => {
  const bills = [vatBill([vatLine('L1', 100, 0.2), vatLine(null, 50, 0)], { alreadyCreditedForeign: 22.6667, alreadyReturnCreditedForeign: 22.6667 })]
  assert.equal(drafted([aheadLine('L1', 10, 4)], bills, { L1: 2 }, { L1: 2 })?.amountForeign, 24)
})

test('mixed VAT: the last units of a bill of goods lines take the rest only when it is rounding', () => {
  // Both lines at their own rates: 120 + 105 = 225. An earlier averaged draft of 2 units of L1 (22.50) does not move money onto L2.
  const bills = [vatBill([vatLine('L1', 100, 0.2), vatLine('L2', 100, 0.05)], { alreadyCreditedForeign: 22.5, alreadyReturnCreditedForeign: 22.5 })]
  assert.equal(drafted([aheadLine('L1', 0, 10), aheadLine('L2', 0, 10)], bills, { L2: 10 }, { L1: 10 })?.amountForeign, 105)
})
