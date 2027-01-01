import assert from 'node:assert/strict'
import test from 'node:test'

import { fullReversalOrderTotal, invoicePostedOrderTotal, type InvoiceSyncRowReader } from '@/lib/domain/accounting/invoice-order-total'
import { planXeroRoundingLine } from '@/lib/connectors/xero/write-path'

/**
 * o3d-hqvrp.389 (round-2 review, medium): the order total on a full-refund / chargeback credit note follows how the INVOICE was posted, not the value of
 * `xero_round_to_order_total_enabled` when the credit note is raised. The setting is deliberately not consulted here at all: flipping it between the invoice and the
 * credit note changes nothing.
 */
type Row = { createdAt: Date; status?: string; externalTransactionId?: string | null; abandonedBeforeRemoteCall?: boolean | null; settlementBasis?: string | null; payload: unknown }
const rowsReader = (rows: Row[]): InvoiceSyncRowReader => ({
  accountingSyncLog: {
    findMany: async () => rows.map((r) => ({ status: 'SYNCED', externalTransactionId: 'xero-1', abandonedBeforeRemoteCall: null, settlementBasis: null, ...r })),
  },
})
/** A confirmed-posted invoice row per payload, newest first. */
const readerWith = (payloads: Array<Record<string, unknown> | null>): InvoiceSyncRowReader =>
  rowsReader(payloads.map((payload, i) => ({ createdAt: new Date(2026, 10, 19 - i), payload })))
/** A refund as stored: its net in the order's currency, and the gross its source stated, where one did. */
const refund = (id: string, over: { chargeback?: boolean; net?: number; statedGross?: number | null; basis?: string | null } = {}) => ({
  id, chargeback: over.chargeback ?? false, totalForeign: over.net ?? 80, statedGrossForeign: over.statedGross ?? null, totalsBasis: over.basis === undefined ? 'NET' : over.basis,
})
/** The order with its VAT, and its refunds. The default is one refund of everything: 80 net plus 20 VAT, the invoice's 100. */
const order = (refunds = [refund('r1')], over: { refundStatus?: string; taxForeign?: number; totalForeign?: number; storeCreditForeign?: number; storeCreditAssessment?: string | null } = {}) => ({
  refundStatus: over.refundStatus ?? 'FULL', taxForeign: over.taxForeign ?? 20, totalForeign: over.totalForeign ?? 100,
  storeCreditForeign: over.storeCreditForeign ?? 0, storeCreditAssessment: over.storeCreditAssessment ?? null, refunds,
})
const FULL = order()
/** `fullReversalOrderTotal` for the refund r1, whose credit note has one line of quantity 1. */
const carried = (reader: InvoiceSyncRowReader, o: Parameters<typeof fullReversalOrderTotal>[2]) => fullReversalOrderTotal(reader, 'o1', o, 'r1', [{ quantity: 1 }])
/** What the connector does with a credit note of these lines, 20% VAT: the rounding line it adds (null: none), or the refusal it throws. */
const connectorRounds = (unitAmounts: number[], orderTotal: number | undefined) => planXeroRoundingLine({
  lines: unitAmounts.map((unitAmount) => ({ quantity: 1, unitAmount, taxType: 'OUTPUT2' })),
  lineAmountsIncludeTax: false, rateOf: () => 20, account: '860', what: 'This credit note', orderTotal,
})

test('invoice posted WITH the rounding line (setting on then) keeps the order total on its credit note, even though the setting is off now', async () => {
  assert.deepEqual(await carried(readerWith([{ orderTotal: 100 }]), FULL), { orderTotal: 100 })
})

test('invoice posted WITHOUT the rounding line (setting off then) gets no order total on its credit note, even though the setting is on now', async () => {
  assert.deepEqual(await carried(readerWith([{ lines: [] }]), FULL), {})
  assert.deepEqual(await carried(readerWith([]), FULL), {})
})

test('a chargeback is a full reversal; a partial refund or a second refund never carries the order total', async () => {
  const r = readerWith([{ orderTotal: 100 }])
  // A chargeback carries it whatever its amount is.
  assert.deepEqual(await carried(r, order([refund('r1', { chargeback: true, net: 1 })], { refundStatus: 'PARTIAL' })), { orderTotal: 100 })
  assert.deepEqual(await carried(r, order([refund('r1')], { refundStatus: 'PARTIAL' })), {})
  assert.deepEqual(await carried(r, order([refund('r0'), refund('r1')])), {})
  assert.deepEqual(await carried(r, null), {})
})

test('a malformed order total on the invoice row is ignored', async () => {
  assert.equal(await invoicePostedOrderTotal(readerWith([{ orderTotal: 'x' }]), 'o1'), null)
  assert.equal(await invoicePostedOrderTotal(readerWith([{ orderTotal: 0 }]), 'o1'), null)
})

test('the order total is read from the order\'s own invoice rows (SALES_INVOICE / SALES_INVOICE_UPDATE) with the ledger-standing columns', async () => {
  let seen: unknown
  const reader: InvoiceSyncRowReader = { accountingSyncLog: { findMany: async (args) => { seen = args; return [] } } }
  assert.equal(await invoicePostedOrderTotal(reader, 'o9'), null)
  const a = seen as { where: { referenceId: string; type: { in: string[] } }; select: Record<string, boolean> }
  assert.equal(a.where.referenceId, 'o9')
  assert.deepEqual(a.where.type.in, ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'])
  for (const k of ['status', 'externalTransactionId', 'abandonedBeforeRemoteCall', 'settlementBasis', 'createdAt', 'payload']) assert.equal(a.select[k], true, k)
})

// Round 3 (medium): the order total comes from the invoice version Xero HOLDS (invoiceToReverse), not the newest pending row.
const OLD_POSTED = { createdAt: new Date('2026-11-01'), payload: { lines: [] } } // posted while the setting was off: no orderTotal
test('a later invoice update that is still PENDING does not lend its order total to the credit note (the newest version is not known to be in Xero)', async () => {
  const r = rowsReader([OLD_POSTED, { createdAt: new Date('2026-11-05'), status: 'PENDING', externalTransactionId: null, payload: { orderTotal: 0.06 } }])
  assert.equal(await invoicePostedOrderTotal(r, 'o1'), null)
  assert.deepEqual(await carried(r, FULL), {})
})

test('a later invoice update that FAILED with an unknown outcome is not skipped to read an older row', async () => {
  const r = rowsReader([
    { createdAt: new Date('2026-11-01'), payload: { orderTotal: 0.06 } },
    { createdAt: new Date('2026-11-05'), status: 'FAILED', externalTransactionId: null, payload: { orderTotal: 0.07 } },
  ])
  assert.equal(await invoicePostedOrderTotal(r, 'o1'), null)
})

test('a later invoice update proven never sent (cancelled before any remote call) is skipped: the confirmed older version decides', async () => {
  const r = rowsReader([
    { createdAt: new Date('2026-11-01'), payload: { orderTotal: 0.06 } },
    { createdAt: new Date('2026-11-05'), status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true, payload: { orderTotal: 0.99 } },
  ])
  assert.equal(await invoicePostedOrderTotal(r, 'o1'), 0.06)
})

test('the newest CONFIRMED_POSTED update decides, over an older invoice', async () => {
  const r = rowsReader([
    { createdAt: new Date('2026-11-01'), payload: { lines: [] } },
    { createdAt: new Date('2026-11-05'), payload: { orderTotal: 0.06 } },
  ])
  assert.equal(await invoicePostedOrderTotal(r, 'o1'), 0.06)
})

// "FULL" may leave a rounding allowance of the net total, and is judged on what was paid after store credit: neither means the refund is the invoice's total.
test('goods refunded and a small shipping charge kept: the note posts its own total, not the invoice\'s', async () => {
  // Order 6004.80: goods 5000 and shipping 4, VAT 1000.80. Refunded 6000.00: the goods and their VAT.
  const result = await carried(readerWith([{ orderTotal: 6004.8 }]), order([refund('r1', { net: 5000 })], { taxForeign: 1000.8, totalForeign: 6004.8 }))
  assert.deepEqual(result, {})
  assert.equal(connectorRounds([5000], result.orderTotal), null)
  assert.throws(() => connectorRounds([5000], 6004.8), /6000\.00 against the order's 6004\.80/)
})

test('an order part-paid with store credit, what was paid refunded: the invoice\'s total is not carried', async () => {
  // Invoice 120 (net 100, VAT 20): 50 came off store credit and the 70 paid is refunded.
  assert.deepEqual(await carried(readerWith([{ orderTotal: 120 }]), order([refund('r1', { net: 58.3333 })], { totalForeign: 70, storeCreditForeign: 50, storeCreditAssessment: 'ASSESSED' })), {})
})

// Invoice 60 (net 50, VAT 10). `totalForeign` is the money left to pay after store credit; the VAT is on all of it.
const SIXTY = { taxForeign: 10, totalForeign: 60 }
const PART_CREDIT = { taxForeign: 10, totalForeign: 45, storeCreditForeign: 15 }

test('the full refund of an order part-paid with counted store credit carries the order total, as an all-money one does', async () => {
  const reader = readerWith([{ orderTotal: 60 }])
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 50 })], SIXTY)), { orderTotal: 60 })
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 50 })], { ...PART_CREDIT, storeCreditAssessment: 'ASSESSED' })), { orderTotal: 60 })
})

test('store credit that is not counted is not part of the order\'s net: no order total is carried', async () => {
  const reader = readerWith([{ orderTotal: 60 }])
  for (const storeCreditAssessment of [null, 'REVIEW_REQUIRED']) {
    assert.deepEqual(await carried(reader, order([refund('r1', { net: 50 })], { ...PART_CREDIT, storeCreditAssessment })), {}, String(storeCreditAssessment))
    assert.deepEqual(await carried(reader, order([refund('r1', { net: 35 })], { ...PART_CREDIT, storeCreditAssessment })), {}, String(storeCreditAssessment))
  }
})

test('store credit changes neither a chargeback nor a refund with a stated gross', async () => {
  const reader = readerWith([{ orderTotal: 60 }])
  for (const storeCreditAssessment of [null, 'ASSESSED']) {
    const over = { ...PART_CREDIT, storeCreditAssessment }
    assert.deepEqual(await carried(reader, order([refund('r1', { chargeback: true, net: 1 })], { ...over, refundStatus: 'PARTIAL' })), { orderTotal: 60 })
    assert.deepEqual(await carried(reader, order([refund('r1', { net: 1, statedGross: 60 })], over)), { orderTotal: 60 })
    assert.deepEqual(await carried(reader, order([refund('r1', { net: 50, statedGross: 45 })], over)), {})
  }
})

test('the full refund of two lines of 0.03 carries the order total, and the note clears the invoice to the penny', async () => {
  // Net 0.06, VAT 0.01 on the whole order: 0.07 was paid. Line by line Xero would make 0.08.
  const result = await carried(readerWith([{ orderTotal: 0.07 }]), order([refund('r1', { net: 0.06 })], { taxForeign: 0.01, totalForeign: 0.07 }))
  assert.deepEqual(result, { orderTotal: 0.07 })
  assert.equal(connectorRounds([0.03, 0.03], result.orderTotal)!.UnitAmount, -0.01)
})

test('a refund of the whole invoice whose note is missing a line still carries the total, so the connector refuses it', async () => {
  const result = await carried(readerWith([{ orderTotal: 100 }]), FULL)
  assert.deepEqual(result, { orderTotal: 100 })
  assert.throws(() => connectorRounds([50], result.orderTotal), /against the order's 100\.00/)
})

test('the gross the refund\'s source stated decides over its net and the order\'s VAT', async () => {
  const reader = readerWith([{ orderTotal: 100 }])
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 1, statedGross: 100 })])), { orderTotal: 100 })
  assert.deepEqual(await carried(reader, order([refund('r1', { statedGross: 96 })])), {})
})

test('the difference allowed is the rounding planner\'s own, which grows with the quantities', async () => {
  // With their VAT (a quarter on this order): 2.5 pennies short is inside one line's bound. Fourteen pennies: outside it, but inside what 4dp can lose on 2000 units.
  const reader = readerWith([{ orderTotal: 100 }])
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 79.98 })])), { orderTotal: 100 })
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 79.89 })])), {})
  assert.deepEqual(await fullReversalOrderTotal(reader, 'o1', order([refund('r1', { net: 79.89 })]), 'r1', [{ quantity: 2000 }]), { orderTotal: 100 })
})

test('a kept part is judged with its VAT: 0.90 net kept is 1.08 gross, beyond what 40 lines allow', async () => {
  // Order net 1000.00, VAT 200.00. Net 999.10 refunded: the note totals 1198.92. The net kept (0.90) is inside the 40-line bound of 1.03, the gross kept (1.08) is not.
  const reader = readerWith([{ orderTotal: 1200 }])
  const lines = Array.from({ length: 40 }, () => ({ quantity: 1 }))
  const asked = (net: number) => fullReversalOrderTotal(reader, 'o1', order([refund('r1', { net })], { taxForeign: 200, totalForeign: 1200 }), 'r1', lines)
  assert.deepEqual(await asked(999.1), {})
  assert.deepEqual(await asked(1000), { orderTotal: 1200 })
})

test('an order with no net has no proportion to take: the refund is judged with the order\'s whole VAT', async () => {
  assert.deepEqual(await carried(readerWith([{ orderTotal: 100 }]), order([refund('r1')], { totalForeign: 20 })), { orderTotal: 100 })
})

test('uncounted store credit that leaves less money than the VAT: the order net is 0, not below it, and the whole VAT is added', async () => {
  // Invoice 60 (net 50, VAT 10): 55 of store credit held for review, 5 left in money.
  const reader = readerWith([{ orderTotal: 60 }])
  const over = { taxForeign: 10, totalForeign: 5, storeCreditForeign: 55, storeCreditAssessment: 'REVIEW_REQUIRED' }
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 50 })], over)), { orderTotal: 60 })
  assert.deepEqual(await carried(reader, order([refund('r1', { net: 20 })], over)), {})
})

test('a refund stored before the net basis keeps the old rule: its total is not net, so it cannot be judged', async () => {
  assert.deepEqual(await carried(readerWith([{ orderTotal: 100 }]), order([refund('r1', { net: 100, basis: null })])), { orderTotal: 100 })
})
