import assert from 'node:assert/strict'
import test from 'node:test'

import { planLineAmend, lineQtyFloor, type PoEditFacts, type PoEditLineFact } from '@/lib/domain/purchasing/po-edit-plan'
import { poFormLineFloorQty } from '@/lib/domain/purchasing/po-form-line-floor'
import { computePurchaseOrderOverBilling } from '@/lib/domain/purchasing/purchasing-reversal-alerts'
import { computeReturnCreditNoteDraft } from '@/lib/domain/purchasing/return-credit-note'
import { returnCreditCheckNotice, returnCreditNotice } from '@/lib/domain/purchasing/return-credit-notice'

// ── Order edit ───────────────────────────────────────────────────────────────

const editLine = (over: Partial<PoEditLineFact> = {}): PoEditLineFact => ({
  id: 'l1', productId: 'p1', sku: 'A', qty: 10, unitCostForeign: 1, unitCostBase: 1, totalForeign: 10, totalBase: 10, taxForeign: 0, taxBase: 0,
  discountAmount: 0, discountStr: null, landedQty: 5, billedQty: 8, returnedQty: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 5,
  qtyClosedBilled: 3, receiptLineCount: 1, liveAsn: [], ...over,
})
const amend = (line: PoEditLineFact, qty: number) => {
  const facts: PoEditFacts = {
    status: 'PARTIALLY_RECEIVED', reference: 'PO-1', lines: [line], costLines: [], billCount: 1, receiptCount: 1, returnCount: 0, asnMapCount: 0,
    hasCostLines: false, anyLanded: true, anyLiveAsn: false, pristine: false,
  }
  // A second, new line keeps something outstanding, so only the rule under test can refuse.
  return planLineAmend(facts, [{ poLineId: line.id, productId: line.productId, qty }, { productId: 'p2', qty: 1 }])
}

test('a line with billed units closed as missing cannot be raised in quantity', () => {
  const raised = amend(editLine(), 11)
  assert.equal(raised.ok, false)
  assert.match(!raised.ok ? raised.error : '', /billed units closed as missing, so its quantity cannot be raised\. Undo that closing first, or put the extra units on a new order\./)
  assert.equal(amend(editLine(), 10).ok, true, 'unchanged')
  assert.equal(amend(editLine({ qtyClosedBilled: 0, billedQty: 5 }), 11).ok, true, 'units closed before they were billed')
  assert.equal(amend(editLine({ qtyClosedShort: 0, qtyClosedBilled: 0, billedQty: 5 }), 11).ok, true, 'nothing closed')
})

test('the order form stops at the same floor as the save', () => {
  for (let landed = 0; landed <= 4; landed++) for (let billed = 0; billed <= 4; billed++) for (let returned = 0; returned <= landed; returned++) {
    for (let short = 0; short <= 3; short++) for (let closedBilled = 0; closedBilled <= Math.min(short, billed); closedBilled++) {
      const server = lineQtyFloor(editLine({ landedQty: landed, billedQty: billed, returnedQty: returned, qtyClosedShort: short, qtyClosedBilled: closedBilled }))
      const form = poFormLineFloorQty({ qtyOrdinaryReceived: landed, qtyBilled: billed, qtyCreditableReturned: returned, qtyClosedShort: short, qtyClosedBilled: closedBilled })
      assert.equal(form, server, JSON.stringify([landed, billed, returned, short, closedBilled]))
    }
  }
  assert.equal(poFormLineFloorQty({ qtyOrdinaryReceived: 0, qtyBilled: 0, qtyCreditableReturned: 0, qtyClosedShort: 2, qtyClosedBilled: 0 }), 2, 'a closed line is locked')
})

// ── The over-billing banner and log ──────────────────────────────────────────

const overBilled = (received: number, returned: number, extra: { reopened?: number; credited?: number } = {}) => {
  const summary = computePurchaseOrderOverBilling({
    lines: [{ id: 'l1', productId: 'p1', qtyReceived: received, qtyReturned: returned, qtyReopened: extra.reopened ?? 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0, qtyCredited: extra.credited }],
    invoices: [{ id: 'i1', invoiceNumber: 'B1', totalBase: 100, lines: [{ poLineId: 'l1', qtyBilled: 10, totalBase: 100 }] }],
  })
  return [summary.hasOverBilling, summary.totalOverBilledQty, summary.totalOverBilledValueBase]
}

test('only units that went back for credit are over-billed, as in the draft credit note', () => {
  assert.deepEqual(overBilled(8, 1), [true, '1', '10'])
  assert.deepEqual(overBilled(5, 0), [false, '0', '0'], 'billed ahead with nothing returned is the prepaid notice’s concern')
  assert.deepEqual(overBilled(10, 3), [true, '3', '30'])
  assert.deepEqual(overBilled(8, 1, { credited: 1 }), [false, '0', '0'], 'credited, and two still to come')
  assert.deepEqual(overBilled(8, 3, { credited: 1 }), [true, '2', '20'])
  assert.deepEqual(overBilled(8, 3, { reopened: 3 }), [false, '0', '0'], 'to be replaced, not credited')
})

// ── An earlier return credit without units, and no hand-entered note ─────────

const draftAfter = (alreadyReturnCredited: number, returned: number, current = 1, coveredUnits: Map<string, number> | null = null) => computeReturnCreditNoteDraft({
  poLines: [{ poLineId: 'L1', qtyReceived: 8, qtyReturned: returned, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }],
  bills: [{ invoiceId: 'INV1', subtotalForeign: 100, totalForeign: 120, fxRateToBase: 1, alreadyCreditedForeign: alreadyReturnCredited, alreadyReturnCreditedForeign: alreadyReturnCredited, createdAt: 1, lines: [{ poLineId: 'L1', qtyBilled: 10, totalForeign: 100 }] }],
  coveredUnits, currentReturnUnits: new Map([['L1', current]]),
})

test('a draft made smaller, or left out, by an earlier credit that records no units is said so', () => {
  const smaller = draftAfter(18, 2)
  assert.equal(smaller.draft?.amountForeign, 6)
  assert.equal(smaller.earlierCreditCounted, true)
  const none = draftAfter(36, 2)
  assert.equal(none.draft, null)
  assert.equal(none.earlierCreditCounted, true)
  const whole = draftAfter(12, 2)
  assert.equal(whole.draft?.amountForeign, 12)
  assert.equal(whole.earlierCreditCounted, undefined, 'the earlier credit paid exactly for its own unit')
  assert.equal(draftAfter(0, 1).earlierCreditCounted, undefined)

  const facts = { suppressedReturnCredit: 0, severalBills: false, earlierCreditCounted: true }
  for (const creditNote of [{ id: 'c' }, null]) {
    const said = returnCreditNotice({ ...facts, creditNote })!
    assert.match(said, /does not say which units it covers[\s\S]*before anything is raised by hand: that credit may already pay for these units/)
    assert.doesNotMatch(said, /hand-entered|[0-9£$€]/)
    assert.equal(returnCreditCheckNotice({ ...facts, creditNote }), said)
  }
})
