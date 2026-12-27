import assert from 'node:assert/strict'
import test from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import { shortCreditGross, shortCreditNetBase } from '@/lib/domain/purchasing/short-closing-credit'
import { shortCreditLinkStart } from '@/lib/domain/purchasing/short-credit-link-start'

/** The expected supplier credit for closed units (the VAT of their own bill line), and where the link dialog starts. */
const line = (poLineId: string | null, totalForeign: number, taxRateValue: number | null, taxReverseCharge = false) =>
  ({ poLineId, totalForeign, taxRateValue, taxReverseCharge })
const gross = (lines: ReturnType<typeof line>[], totalForeign: number, subtotalForeign: number, net = 20) =>
  shortCreditGross({ lines, totalForeign, subtotalForeign }, 'a', net, 'GBP').toFixed(2)

test('the units take the VAT of their own bill line when the bill has more than one rate', () => {
  assert.equal(gross([line('a', 100, 0.2), line(null, 50, 0)], 170, 150), '24.00')
  assert.equal(gross([line('a', 100, 0), line(null, 50, 0.2)], 160, 150), '20.00')
  assert.equal(gross([line('a', 100, 0.2), line('b', 100, 0.05)], 225, 200), '24.00')
})

test('one rate, or a rate that is not stored: the bill figure, as before', () => {
  // The bill's own tax total wins over a rate times the net, to the cent.
  assert.equal(gross([line('a', 0.03, 0.2), line('a', 0.03, 0.2), line('a', 0.03, 0.2)], 0.12, 0.09, 0.09), '0.12')
  assert.equal(gross([line('a', 100, null), line(null, 50, 0)], 170, 150), '22.67')
  assert.equal(gross([line('a', 100, 0.2), line(null, 50, null)], 170, 150), '22.67')
})

test('reverse charge: the units owe the supplier no VAT of their own', () => {
  assert.equal(gross([line('a', 100, 0.2, true), line(null, 50, 0.2)], 180, 150), '20.00')
  assert.equal(gross([line('a', 100, 0.2, true)], 120, 100), '20.00')
})

test('the net of a credit for the units follows the same rate, and is left to the bill average otherwise', () => {
  const mixed = { lines: [line('a', 100, 0.2), line(null, 50, 0)], totalForeign: 170, subtotalForeign: 150 }
  const pieces = [{ poLineId: 'a', netForeign: 20 }]
  assert.equal(shortCreditNetBase(mixed, pieces, toDecimal(24), 'GBP')?.toFixed(2), '20.00')
  assert.equal(shortCreditNetBase(mixed, pieces, toDecimal('24.03'), 'GBP')?.toFixed(4), '20.0250')
  assert.equal(shortCreditNetBase({ lines: [line('a', 100, 0.2)], totalForeign: 120, subtotalForeign: 100 }, pieces, toDecimal(24), 'GBP'), null)
})

test('the link dialog: units with no note first, else units whose only note is the draft IMS made and a note is there to replace it', () => {
  const piece = (id: string, closingId: string, billId: string, hasDraft: boolean) => ({ id, closingId, billId, hasDraft })
  const start = (waiting: ReturnType<typeof piece>[], notes: Array<{ billId: string }>) => {
    const found = shortCreditLinkStart('c1', waiting, notes)
    return found && [found.billId, found.pieces.map((p) => p.id), found.ticked, found.draftsOnly]
  }
  const drafted = piece('1', 'c1', 'b1', true)
  assert.equal(start([drafted], []), null, 'nothing to link it to')
  assert.equal(start([drafted], [{ billId: 'b2' }]), null, 'the note is on another bill')
  assert.deepEqual(start([drafted, piece('2', 'c2', 'b1', true)], [{ billId: 'b1' }]), ['b1', ['1', '2'], ['1'], true])
  assert.deepEqual(start([drafted, piece('3', 'c1', 'b2', false)], [{ billId: 'b1' }]), ['b2', ['3'], ['3'], false])
  assert.equal(start([piece('4', 'c2', 'b1', false)], [{ billId: 'b1' }]), null, 'another closing')
})
