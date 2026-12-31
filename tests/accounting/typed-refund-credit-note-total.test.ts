import assert from 'node:assert/strict'
import test from 'node:test'

import { closingCreditNoteTotal, typedRefundCreditNoteTotal, type ClosingCreditNoteReader } from '@/lib/domain/accounting/closing-credit-note-total'
import { EU_VAT_TREATMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/eu-vat-treatment'
import { postedCreditNoteModel, predictedPostedTotal } from '@/lib/domain/sales/credit-note-document'
import { recordedRefundGross } from '@/lib/domain/sales/refund-remaining'

/**
 * A shop refund typed with VAT included is stored net, and the credit note has to total the typed figure. Every figure below is read from the
 * payload as built: what the writer predicts Xero holds, and what the PDF prints.
 */
const RATES: Record<string, number> = { OUTPUT2: 20, OUTPUT10: 10, ECZROUTPUTSERVICES: 0 }
const deps = { loadRates: async () => ({ ok: true as const, rateOf: (t: string) => RATES[t] ?? null }) }

/** A line as the hand-off builds it from a typed figure: the net at 4dp. */
const line = (gross: number, taxType = 'OUTPUT2') => {
  const rate = RATES[taxType]! / 100
  return { description: 'Widget', quantity: 1, unitAmount: Math.round((gross / (1 + rate)) * 10000) / 10000, taxType, taxRatePosted: rate, accountCode: '200' }
}
const payloadOf = (lines: Array<ReturnType<typeof line>>, extra: Record<string, unknown> = {}) => ({ creditNoteNumber: 'CN-1', lines, lineAmountsIncludeTax: false, ...extra })

const reader = (storefrontAmountForeign: number | null, easFeeGapForeign: number | null = null) => ({ salesOrderRefund: { findUnique: async () => ({ storefrontAmountForeign, easFeeGapForeign }) } })
const input = (payload: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ refundId: 'self', connector: 'xero' as string | null, currency: 'GBP', roundingAccount: '860' as string | null, payload, ...over })
const run = (payload: Record<string, unknown>, typed: number | null, over: Record<string, unknown> = {}, gap: number | null = null) => typedRefundCreditNoteTotal(reader(typed, gap), input(payload, over), deps)

/** [what Xero is predicted to hold, what the PDF totals, whether the PDF has a Rounding line]. */
function posted(payload: Record<string, unknown>): [number | null, number, boolean] {
  const lines = payload.lines as Array<ReturnType<typeof line>>
  const orderTotal = payload.orderTotal as number | undefined
  const closingTarget = payload.closingTarget as { previous: number | null } | undefined
  const model = postedCreditNoteModel({ currency: 'GBP', payloadLines: lines, lineAmountsIncludeTax: false, vatIsOwnLine: false, rateOf: (i) => lines[i]!.taxRatePosted, orderTotal, closingTarget })
  return [
    predictedPostedTotal({ currency: 'GBP', payloadLines: lines, lineAmountsIncludeTax: false, orderTotal }),
    model.total.gross,
    model.rows.some((row) => row.description === 'Rounding adjustment'),
  ]
}

test('0.15, 9.99 and 11.49 post for exactly what was typed, with a Rounding line', async () => {
  for (const typed of [0.15, 9.99, 11.49]) {
    const built = payloadOf([line(typed)])
    assert.notEqual(posted(built)[0], typed, `${typed} drifts without a target`)
    assert.deepEqual(posted(await run(built, typed)), [typed, typed, true], String(typed))
  }
})

test('18.35 is reached by its own lines: the payload is left as it was, with no Rounding line', async () => {
  const built = payloadOf([line(18.35)])
  assert.equal(await run(built, 18.35), built)
  assert.deepEqual(posted(built), [18.35, 18.35, false])
})

test('several typed lines, a line at another rate and a reverse-charge line total what was typed', async () => {
  for (const [lines, typed] of [
    [[line(0.15), line(0.15), line(9.99)], 10.29],
    [[line(0.15), line(5.5, 'OUTPUT10')], 5.65],
    [[line(0.15), line(7, 'ECZROUTPUTSERVICES')], 7.15],
  ] as const) {
    const [xero, pdf] = posted(await run(payloadOf([...lines]), typed))
    assert.deepEqual([xero, pdf], [typed, typed], String(typed))
  }
})

test('left exactly as it was', async () => {
  const built = payloadOf([line(0.15)])
  const same = async (note: string, result: Promise<Record<string, unknown>>, payload: Record<string, unknown> = built) => assert.equal(await result, payload, note)
  await same('nothing typed', run(built, null))
  await same('a fee gap: the storefront amount is not the credit note figure', run(built, 0.15, {}, 2))
  await same('no Rounding account', run(built, 0.15, { roundingAccount: '' }))
  await same('not Xero', run(built, 0.15, { connector: 'quickbooks' }))
  await same('a difference that is not rounding', run(built, 0.5))
  const scheme = payloadOf([line(0.15)], { [EU_VAT_TREATMENT_PAYLOAD_KEY]: { route: 'scheme' } })
  await same('an EU scheme document', run(scheme, 0.15), scheme)
  const full = payloadOf([line(0.15)], { orderTotal: 0.16 })
  await same('a reversal of the whole invoice keeps the invoice figure', run(full, 0.15), full)
})

test('the refund that closes the order totals what is left of the invoice, and falls back past the typed figure', async () => {
  const typed = await run(payloadOf([line(0.15)]), 0.15)
  const invoice = { status: 'SYNCED', externalTransactionId: 'x-so', abandonedBeforeRemoteCall: null, settlementBasis: null, createdAt: new Date('2026-12-01'), payload: payloadOf([line(0.15)]), referenceId: 'so', connector: 'xero' }
  const closing: ClosingCreditNoteReader = {
    salesOrder: { findUnique: async () => ({ refundStatus: 'FULL', accountingInvoiceId: 'x-so' }) },
    salesOrderRefund: { findMany: async () => [{ id: 'self', chargeback: false, createdAt: new Date('2026-12-02') }] },
    accountingSyncLog: { findMany: async () => [invoice] },
  }
  const result = await closingCreditNoteTotal(closing, { orderId: 'so', refundId: 'self', connector: 'xero', currency: 'GBP', roundingAccount: '860', payload: typed }, deps)
  // The invoice posted line by line, at 0.16.
  assert.equal(result.orderTotal, 0.16)
  assert.deepEqual(result.closingTarget, { previous: null })
})

test('a typed refund counts at the typed figure when a later refund takes what is left', () => {
  const order = { storeCreditForeign: null, storeCreditAssessment: null } as never
  const facts = { statedGrossForeign: null, paidGrossForeign: null, storefrontAmountForeign: 0.15, easFeeGapForeign: null }
  assert.equal(recordedRefundGross(order, facts), 0.15)
  assert.equal(recordedRefundGross(order, { ...facts, easFeeGapForeign: 2 }), null)
})
