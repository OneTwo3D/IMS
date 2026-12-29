import assert from 'node:assert/strict'
import test from 'node:test'

import { closingCreditNoteTotal, type ClosingCreditNoteReader } from '@/lib/domain/accounting/closing-credit-note-total'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { creditNotePayloadGrossCents } from '@/lib/connectors/xero/order-credit-notes'
import { postedCreditNoteModel, predictedPostedTotal } from '@/lib/domain/sales/credit-note-document'
import { planXeroRoundingLine, predictXeroDocumentTotal, xeroUnitDpFields } from '@/lib/connectors/xero/write-path'
import { salesInvoiceRoundingInput } from '@/lib/connectors/xero/invoices'
import type { InvoiceData } from '@/lib/connectors/types'

/**
 * The credit note that closes an order totals what is left of the invoice. Four goods of 20.83 + 20% VAT: 99.96 on an invoice rounded to the order total,
 * 100.00 on one posted per line. Every condition under which NOTHING is changed has its own case: the payload that comes back is the very object handed in.
 */
const RATES: Record<string, number> = { OUTPUT2: 20, OUTPUT10: 10, ZERORATEDOUTPUT: 0, TAX81: 8.1, ECZROUTPUTSERVICES: 0 }
const rateOf = (t: string) => RATES[t] ?? null
const deps = { loadRates: async () => ({ ok: true as const, rateOf }) }

const line = (unitAmount: number, quantity = 1, taxType = 'OUTPUT2') => ({ description: 'Widget', quantity, unitAmount, taxType, taxRatePosted: (RATES[taxType] ?? 20) / 100, accountCode: '200' })
const invoicePayload = (orderTotal?: number, extra: Record<string, unknown> = {}) => ({ lines: [line(20.83), line(20.83), line(20.83), line(20.83)], lineAmountsIncludeTax: false, ...(orderTotal === undefined ? {} : { orderTotal }), ...extra })
const creditPayload = (extra: Record<string, unknown> = {}, lines = [line(20.83)]) => ({ creditNoteNumber: 'CN-1', lines, lineAmountsIncludeTax: false, ...extra })

type SyncRow = { status: string; externalTransactionId: string | null; abandonedBeforeRemoteCall: boolean | null; settlementBasis: string | null; createdAt: Date; payload: unknown; referenceId: string; connector: string }
const syncRow = (referenceId: string, payload: unknown, over: Partial<SyncRow> = {}): SyncRow => ({ status: 'SYNCED', externalTransactionId: `x-${referenceId}`, abandonedBeforeRemoteCall: null, settlementBasis: null, createdAt: new Date('2026-12-01'), payload, referenceId, connector: 'xero', ...over })
const queued = { status: 'PENDING', externalTransactionId: null }

type World = {
  status?: string
  invoiceId?: string | null
  invoices?: SyncRow[]
  /** The earlier refunds: id and the CREDIT_NOTE rows of each. Default: three of one unit, posted. */
  earlier?: Array<[string, SyncRow[]]>
  chargeback?: boolean
  /** Refunds created after this one. */
  later?: string[]
}
function reader(world: World = {}): ClosingCreditNoteReader & { deletedFilter: unknown[] } {
  const earlier = world.earlier ?? ['r1', 'r2', 'r3'].map((id): [string, SyncRow[]] => [id, [syncRow(id, creditPayload())]])
  const deletedFilter: unknown[] = []
  return {
    deletedFilter,
    salesOrder: { findUnique: async () => ({ refundStatus: world.status ?? 'FULL', accountingInvoiceId: world.invoiceId === undefined ? 'x-so' : world.invoiceId }) },
    salesOrderRefund: {
      findMany: async (args) => {
        deletedFilter.push(args.where.deletedAt)
        return [
          ...earlier.map(([id], i) => ({ id, chargeback: false, createdAt: new Date(2026, 11, 2 + i) })),
          { id: 'self', chargeback: world.chargeback ?? false, createdAt: new Date(2026, 11, 20) },
          ...(world.later ?? []).map((id) => ({ id, chargeback: false, createdAt: new Date(2026, 11, 21) })),
        ]
      },
    },
    accountingSyncLog: {
      findMany: async (args) => args.where.referenceType === 'SalesOrder'
        ? world.invoices ?? [syncRow('so', invoicePayload(99.96))]
        : earlier.flatMap(([, rows]) => rows),
    },
  }
}
const input = (payload: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ orderId: 'so', refundId: 'self', connector: 'xero' as string | null, currency: 'GBP', roundingAccount: '860' as string | null, payload, ...over })
const run = (world: World = {}, payload: Record<string, unknown> = creditPayload(), over: Record<string, unknown> = {}) => closingCreditNoteTotal(reader(world), input(payload, over), deps)

/** What Xero holds for a credit note payload: the writer's own planner and predictor. */
function xeroTotal(p: { lines: Array<ReturnType<typeof line>>; orderTotal?: unknown }): number {
  const adjustment = planXeroRoundingLine({ lines: p.lines, lineAmountsIncludeTax: false, rateOf, account: '860', orderTotal: typeof p.orderTotal === 'number' ? p.orderTotal : null, what: 't' })
  const sent = p.lines.map((l) => ({ quantity: l.quantity, unitAmount: xeroUnitDpFields(l.quantity, l.unitAmount).UnitAmount, taxType: l.taxType }))
  if (adjustment) sent.push({ quantity: 1, unitAmount: Number(adjustment.UnitAmount), taxType: 'NONE' })
  const total = predictXeroDocumentTotal(sent, false, rateOf)
  assert.ok(total.ok)
  return total.total.toNumber()
}

/** The payload comes back as the same object: what posts is exactly what posted before. */
async function unchanged(world: World, payload: Record<string, unknown> = creditPayload(), over: Record<string, unknown> = {}, note = '') {
  assert.equal(await run(world, payload, over), payload, note)
}

test('setting on: the last of four is told 24.96, so the four come to the invoice\'s 99.96; the PDF says the same', async () => {
  const payload = creditPayload()
  const out = await run({}, payload)
  assert.deepEqual(out, { ...payload, orderTotal: 24.96, closingTarget: { previous: null } })
  assert.equal((3 * xeroTotal(creditPayload()) + xeroTotal(out as never)).toFixed(2), '99.96')
  const model = postedCreditNoteModel({ currency: 'GBP', payloadLines: (out as ReturnType<typeof creditPayload>).lines, lineAmountsIncludeTax: false, vatIsOwnLine: false, rateOf: () => 0.2, orderTotal: 24.96, closingTarget: { previous: null }, roundingAccountMapped: true })
  assert.equal(model.total.gross, 24.96)
  assert.deepEqual(model.rows.map((r) => [r.description, r.gross]), [['Widget', 25], ['Rounding adjustment', -0.04]])
  assert.equal(predictedPostedTotal({ currency: 'GBP', payloadLines: (out as ReturnType<typeof creditPayload>).lines, lineAmountsIncludeTax: false, orderTotal: 24.96 }), 24.96)
  assert.equal(xeroTotal(out as never), 24.96)
})

test('setting off: 100.00 against 100.00, one credit note of four units or the last of two', async () => {
  const off = [syncRow('so', invoicePayload())]
  const invoice = salesInvoiceRoundingInput(invoicePayload() as unknown as InvoiceData)
  const invoiceTotal = predictXeroDocumentTotal(invoice.lines.map((l) => ({ ...l })), false, rateOf)
  assert.ok(invoiceTotal.ok && invoiceTotal.total.toNumber() === 100, 'the invoice posted per line says 100.00')
  // One credit note of 4 x 20.83 would total 99.98.
  const all = creditPayload({}, [line(20.83, 4)])
  assert.equal(xeroTotal(all), 99.98)
  const one = await run({ invoices: off, earlier: [] }, all)
  assert.equal(one.orderTotal, 100)
  assert.equal(xeroTotal(one as never), 100)
  // Two, then two: the first says 49.99, the last 50.01.
  const two = creditPayload({}, [line(20.83, 2)])
  const last = await run({ invoices: off, earlier: [['r1', [syncRow('r1', two)]]] }, two)
  assert.equal((xeroTotal(two) + xeroTotal(last as never)).toFixed(2), '100.00')
})

test('the invoice total includes shipping, discount and the Rounding line the invoice writer adds; EUR, and a currency without decimals', async () => {
  const invoice = { lines: [line(20.83, 4)], lineAmountsIncludeTax: false, shippingAmount: 5, shippingAccountCode: '260', shippingTaxType: 'OUTPUT2', discountAmount: 10, discountAccountCode: '220', discountTaxType: 'OUTPUT2' }
  // 99.98 + 6.00 - 12.00 = 93.98 per line; the credit note reverses goods, shipping and discount lines: told nothing when it already matches.
  const reversal = creditPayload({ currency: 'EUR' }, [line(20.83, 4), line(5), line(-10)])
  await unchanged({ invoices: [syncRow('so', invoice)], earlier: [] }, reversal, { currency: 'EUR' })
  const rounded = await run({ invoices: [syncRow('so', { ...invoice, orderTotal: 93.96 })], earlier: [] }, reversal, { currency: 'EUR' })
  assert.equal(rounded.orderTotal, 93.96)
  // No decimals: three of 1005 at 8.1% on one invoice line total 3259.22; credited one at a time (1086.41 each) the last is told the 1086.40 that is left.
  const yen = { lines: [line(1005, 3, 'TAX81')], lineAmountsIncludeTax: false }
  const unit = creditPayload({}, [line(1005, 1, 'TAX81')])
  const third = await run({ invoices: [syncRow('so', yen)], earlier: [['r1', [syncRow('r1', unit)]], ['r2', [syncRow('r2', unit)]]] }, unit, { currency: 'JPY' })
  assert.equal(third.orderTotal, 1086.4)
})

test('a chargeback closes the order whatever the refund status says', async () => {
  assert.equal((await run({ chargeback: true, status: 'PARTIAL' })).orderTotal, 24.96)
})

test('a queued earlier credit note counts at what its frozen payload posts; a row proven never sent beside it is ignored; a deleted refund is not asked for', async () => {
  const earlier: World['earlier'] = [
    ['r1', [syncRow('r1', creditPayload(), queued)]],
    ['r2', [syncRow('r2', creditPayload(), { status: 'PROCESSING', externalTransactionId: null })]],
    ['r3', [syncRow('r3', creditPayload({ lines: [] }), { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true }), syncRow('r3', creditPayload())]],
  ]
  assert.equal((await run({ earlier })).orderTotal, 24.96)
  const r = reader({})
  await closingCreditNoteTotal(r, input(creditPayload()), deps)
  assert.deepEqual(r.deletedFilter, [null])
})

test('an earlier credit note that is unsure in any way: no target', async () => {
  const bad: Array<[string, SyncRow[]]> = [
    ['never queued', []],
    ['failed', [syncRow('r1', creditPayload(), { status: 'FAILED', externalTransactionId: null })]],
    ['cancelled, not proven unsent', [syncRow('r1', creditPayload(), { status: 'CANCELLED', externalTransactionId: null })]],
    ['cancelled, proven unsent, nothing after it', [syncRow('r1', creditPayload(), { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true })]],
    ['a document id a person typed', [syncRow('r1', creditPayload(), { settlementBasis: 'OPERATOR_ASSERTION' })]],
    ['two rows that both may have posted', [syncRow('r1', creditPayload()), syncRow('r1', creditPayload())]],
    ['refused when built', [syncRow('r1', creditPayload({ _euVatCreditNoteRefused: { reason: 'by hand' } }), queued)]],
    ['payload removed by retention', [syncRow('r1', {})]],
    ['on another connector', [syncRow('r1', creditPayload(), { connector: 'quickbooks' })]],
    ['on a tax code with no known rate', [syncRow('r1', creditPayload({}, [line(20.83, 1, 'MYSTERY')]))]],
  ]
  for (const [why, rows] of bad) {
    await unchanged({ earlier: [['r1', rows], ['r2', [syncRow('r2', creditPayload())]], ['r3', [syncRow('r3', creditPayload())]]] }, creditPayload(), {}, why)
  }
})

test('the invoice total is not known: no target', async () => {
  const cases: Array<[string, World]> = [
    ['no invoice row', { invoices: [] }],
    ['the invoice is only queued', { invoices: [syncRow('so', invoicePayload(99.96), queued)] }],
    ['an update of unknown outcome', { invoices: [syncRow('so', invoicePayload(99.96)), syncRow('so', invoicePayload(99.96), { status: 'FAILED', externalTransactionId: null, createdAt: new Date('2026-12-05') })] }],
    ['the order no longer links to an invoice (voided and deleted)', { invoiceId: null }],
    ['the order links to another document (re-issued)', { invoiceId: 'x-other' }],
    ['store credit is settled onto it when it posts', { invoices: [syncRow('so', invoicePayload(99.96, { _storeCreditSettlement: {} }))] }],
    ['an EU scheme invoice', { invoices: [syncRow('so', invoicePayload(99.96, { _euVatTreatment: { applied: true, route: 'scheme' } }))] }],
    ['retention removed its payload', { invoices: [syncRow('so', {})] }],
    ['a tax code with no known rate', { invoices: [syncRow('so', { lines: [line(20.83, 1, 'MYSTERY')], lineAmountsIncludeTax: false })] }],
  ]
  for (const [why, world] of cases) await unchanged(world, creditPayload(), {}, why)
})

test('the gap is past the planner\'s cap: no target', async () => {
  await unchanged({ earlier: [['r1', [syncRow('r1', creditPayload({}, [line(20.83, 2)]))]]] })
  await unchanged({ invoices: [syncRow('so', invoicePayload(101))] })
})

test('no Rounding account, another connector, a three-decimal currency, or a gap of zero: no target', async () => {
  await unchanged({}, creditPayload(), { roundingAccount: '' })
  await unchanged({}, creditPayload(), { roundingAccount: null })
  await unchanged({}, creditPayload(), { connector: 'quickbooks' })
  await unchanged({}, creditPayload(), { connector: null })
  await unchanged({}, creditPayload(), { currency: 'KWD' })
  await unchanged({ invoices: [syncRow('so', invoicePayload())] })
})

test('not the refund that closes the order: a partial refund, or one with a later refund', async () => {
  await unchanged({ status: 'PARTIAL' })
  await unchanged({ later: ['r9'] })
})

test('an EU scheme or refused credit note is left alone', async () => {
  await unchanged({}, creditPayload({ _euVatTreatment: { applied: true, document: 'credit-note', route: 'scheme' } }))
  await unchanged({}, creditPayload({ _euVatCreditNoteRefused: { reason: 'by hand' } }))
})

test('anything thrown on the way leaves the payload as it was', async () => {
  const payload = creditPayload()
  const failing = reader({})
  failing.accountingSyncLog.findMany = async () => { throw new Error('database gone') }
  assert.equal(await closingCreditNoteTotal(failing, input(payload), deps), payload)
  assert.equal(await closingCreditNoteTotal(reader({}), input(payload), { loadRates: async () => { throw new Error('x') } }), payload)
  assert.equal(await closingCreditNoteTotal(reader({}), input(payload), { loadRates: async () => ({ ok: false as const, error: 'unreadable' }) }), payload)
})

test('reverse charge and a fee line: the target holds where the codes are known at 0%', async () => {
  const rc = (n: number) => line(n, 1, 'ECZROUTPUTSERVICES')
  const invoice = { lines: [rc(20.83), rc(20.83)], lineAmountsIncludeTax: false, orderTotal: 41.65 }
  const out = await run({ invoices: [syncRow('so', invoice)], earlier: [['r1', [syncRow('r1', creditPayload({}, [rc(20.83)]))]]] }, creditPayload({}, [rc(20.83)]))
  assert.equal(out.orderTotal, 20.82)
  const fee = { lines: [line(20.83), { ...line(3, 1, 'ZERORATEDOUTPUT') }], lineAmountsIncludeTax: false, orderTotal: 27.99 }
  const withFee = await run({ invoices: [syncRow('so', fee)], earlier: [] }, creditPayload({}, [line(20.83), line(3, 1, 'ZERORATEDOUTPUT')]))
  assert.equal(withFee.orderTotal, 27.99)
})

test('the target changes neither the posting key nor the total the duplicate check compares', async () => {
  const payload = creditPayload()
  const out = await run({}, payload)
  assert.equal(accountingPayloadKey('k', out), accountingPayloadKey('k', payload))
  assert.equal(creditNotePayloadGrossCents(out, null), creditNotePayloadGrossCents(payload, null))
  assert.equal(creditNotePayloadGrossCents({ ...out, closingTarget: { previous: 25 } }, null), 2500)
})

test('the PDF without the Rounding account mapped, or with a target it cannot plan, prints what posts without the target', async () => {
  const lines = creditPayload().lines
  const base = { currency: 'GBP', payloadLines: lines, lineAmountsIncludeTax: false, vatIsOwnLine: false, rateOf: () => 0.2 }
  assert.equal(postedCreditNoteModel({ ...base, orderTotal: 24.96, closingTarget: { previous: null }, roundingAccountMapped: false }).total.gross, 25)
  // A payload queued before closing targets, told a figure rounding cannot explain: printed without it, never refused.
  assert.equal(postedCreditNoteModel({ ...base, orderTotal: 99 }).total.gross, 25)
  // No orderTotal: exactly as before.
  assert.equal(postedCreditNoteModel(base).total.gross, 25)
})
