import assert from 'node:assert/strict'
import test from 'node:test'

import { planXeroRoundingLine, predictXeroDocumentTotal, unitDpChangesAnyLine, xeroAmountDp } from '@/lib/connectors/xero/write-path'

/** The rounding planner and the total predictor work at the document currency's minor units; no currency (or GBP) is the original two decimals. */
const rateOf = (t: string): number | null => ({ ZERO: 0, STD: 20, NONE: 0 } as Record<string, number>)[t] ?? null

test('xeroAmountDp: minor units by currency, two when none is named', () => {
  assert.deepEqual(['JPY', 'GBP', 'KWD', 'CLF', 'UYW'].map((c) => xeroAmountDp(c)), [0, 2, 3, 4, 4])
  assert.equal(xeroAmountDp(undefined), 2)
  assert.equal(xeroAmountDp(null), 2)
})

test('predicted totals round the line and its tax to the currency minor unit', () => {
  const total = (c: string | undefined, q: number, u: number) => {
    const p = predictXeroDocumentTotal([{ quantity: q, unitAmount: u, taxType: 'STD' }], false, rateOf, c)
    assert.ok(p.ok)
    return p.total.toString()
  }
  assert.equal(total('JPY', 3, 33.4), '120')          // 100.2 -> 100, tax 20
  assert.equal(total('KWD', 1, 10.0005), '12.001')    // 10.001 (3dp, half-up) + tax round3(2.0002)=2.000 -> 12.001
  assert.equal(total('CLF', 1, 1.00005), '1.2001')    // 1.0001 + 0.2000
  assert.equal(total(undefined, 1, 10.005), '12.01')  // unchanged two-decimal behaviour
  assert.equal(total('GBP', 1, 10.005), '12.01')
})

test('plan: JPY (0dp) needs no adjustment where 4dp changes no whole-yen line; a lossy line is adjusted in whole yen', () => {
  assert.equal(planXeroRoundingLine({ lines: [{ quantity: 3, unitAmount: 33.4, taxType: 'ZERO' }], lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc', currency: 'JPY' }), null)
  // 100000 x 0.333346 = 33334.6 -> 33335 in IMS; Xero keeps 0.3333 and holds 33330: the adjustment is +5 whole yen (not 0.02 pretending to be yen).
  const line = planXeroRoundingLine({ lines: [{ quantity: 100000, unitAmount: 0.333346, taxType: 'ZERO' }], lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc', currency: 'JPY' })
  assert.deepEqual(line, { Description: 'Rounding adjustment', Quantity: 1, UnitAmount: 5, AccountCode: '860', TaxType: 'NONE' })
})

test('plan: KWD (3dp) adjustment is sized in fils, and the adjusted document reaches the IMS total', () => {
  const lines = [{ quantity: 300, unitAmount: 0.333342, taxType: 'ZERO' }]
  const line = planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc', currency: 'KWD' })
  assert.equal(line?.UnitAmount, 0.013)
  // the same document with no currency (two decimals) is sized as before
  assert.equal(planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc' })?.UnitAmount, 0.01)
})

test('plan: CLF (4dp) adjustment is sized in 0.0001 and a missing account still refuses', () => {
  const lines = [{ quantity: 3, unitAmount: 0.33336666, taxType: 'ZERO' }]
  assert.equal(planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc', currency: 'CLF' })?.UnitAmount, -0.0001)
  assert.throws(() => planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '', what: 'Doc', currency: 'CLF' }), /Rounding account/)
})

test('plan: GBP is exactly the original two-decimal behaviour', () => {
  const lines = [{ quantity: 300, unitAmount: 0.33342, taxType: 'STD' }]
  const a = planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc', currency: 'GBP' })
  const b = planXeroRoundingLine({ lines, lineAmountsIncludeTax: false, rateOf, account: '860', what: 'Doc' })
  assert.deepEqual(a, b)
  assert.equal(a?.UnitAmount, 0.02)
  assert.equal(unitDpChangesAnyLine(lines, 'GBP'), unitDpChangesAnyLine(lines))
})
