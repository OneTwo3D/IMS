import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { applyEuVatTreatment, predictedUntaxedTotal, type EuVatTreatmentPlan, type TreatablePayload } from '../../lib/domain/accounting/eu-vat-treatment'
import { findSalesDocumentTaxTypeProblems } from '../../lib/domain/accounting/sales-document-tax-types'

/**
 * A gift card / multi-purpose voucher is No VAT (owner ruling). The EU scheme treatment re-types goods to the scheme's zero-rated code, but it must leave a gift-card line on NONE with its kind, and the scheme's
 * recovered-VAT line and rounding must still add up with the voucher in the order. The VAT amount is the tax WooCommerce collected, which a voucher never carries, so the voucher is in no VAT base.
 */
const SCHEME_TYPE = 'ZERORATEDOUTPUT'
const bind = { taxRateId: 'ims-rate', taxRateBasis: 'sales_line' }

function payload(opts: { voucher: 'plugin' | 'operator' | 'none' }): TreatablePayload {
  return {
    currency: 'EUR',
    lines: [
      { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'OUTPUT_CHARGED', ...bind },
      ...(opts.voucher === 'plugin' ? [{ description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }] : []),
      ...(opts.voucher === 'operator' ? [{ description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'OUTPUT_CHARGED', ...bind }] : []),
    ],
    lineAmountsIncludeTax: false,
  }
}

function plan(opts: { voucher: boolean; kind: 'scheme' | 'none' | 'b2b'; orderTotal?: string; operatorLine?: boolean }): EuVatTreatmentPlan {
  const n = opts.voucher ? 2 : 1
  const route: EuVatTreatmentPlan['route'] = opts.kind === 'scheme'
    ? { kind: 'scheme', regime: 'IOSS', vatAccount: '821', vatAmount: '19.00', schemePostingTaxType: SCHEME_TYPE, vatDescription: 'IOSS VAT collected — DE 19%' }
    : opts.kind === 'b2b' ? { kind: 'b2b_zero_rate' } : { kind: 'none' }
  return {
    route, lineKinds: Array(n).fill('goods'), feeAccount: '232', roundingAccount: '860', lineTax: Array(n).fill('0'), schemePostingTypeProblem: null,
    orderTotal: opts.orderTotal ?? (opts.kind === 'scheme' ? (opts.voucher ? '144.00' : '119.00') : '125.00'),
    ...(opts.operatorLine === true ? { operatorGiftCardLines: [false, true] } : {}),
  }
}

test('scheme order with a plugin-flagged gift card: the gift card stays NONE with its kind, goods go to the scheme type, the VAT line holds only the collected VAT, the total is the order', () => {
  const treated = applyEuVatTreatment(payload({ voucher: 'plugin' }), plan({ voucher: true, kind: 'scheme' }))
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  const [goods, card, vat, ...rest] = treated.payload.lines
  assert.equal(goods!.taxType, SCHEME_TYPE)
  assert.equal(card!.taxType, 'NONE')
  assert.equal(card!.noTaxKind, 'gift-card-no-tax')
  assert.equal(card!.unitAmount, 25)
  assert.deepEqual([vat!.noTaxKind, vat!.unitAmount, vat!.accountCode], ['eu-vat-recovery', 19, '821'])
  assert.deepEqual(rest, [], 'no rounding line: voucher in the order total, not in the VAT')
  assert.equal(predictedUntaxedTotal(treated.payload)!.toFixed(2), '144.00')
  assert.deepEqual(findSalesDocumentTaxTypeProblems(treated.payload as never), [])
})

test('scheme order with an operator-resolved gift card (flagged unknown by the plugin): also left on NONE, rate binding dropped, kind named', () => {
  const treated = applyEuVatTreatment(payload({ voucher: 'operator' }), plan({ voucher: true, kind: 'scheme', operatorLine: true }))
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  const card = treated.payload.lines[1]!
  assert.equal(card.taxType, 'NONE')
  assert.equal(card.noTaxKind, 'gift-card-no-tax')
  assert.equal('taxRateId' in card, false)
  assert.equal(treated.payload.lines[0]!.taxType, SCHEME_TYPE)
  assert.equal(predictedUntaxedTotal(treated.payload)!.toFixed(2), '144.00')
  assert.deepEqual(findSalesDocumentTaxTypeProblems(treated.payload as never), [])
})

test('scheme rounding with a gift card present still posts one rounding line and totals the order', () => {
  const treated = applyEuVatTreatment(payload({ voucher: 'plugin' }), plan({ voucher: true, kind: 'scheme', orderTotal: '144.01' }))
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  const rounding = treated.payload.lines.filter((l) => l.noTaxKind === 'rounding-difference')
  assert.equal(rounding.length, 1)
  assert.equal(rounding[0]!.unitAmount, 0.01)
  assert.equal(treated.payload.lines.find((l) => l.noTaxKind === 'gift-card-no-tax')!.unitAmount, 25)
  assert.equal(predictedUntaxedTotal(treated.payload)!.toFixed(2), '144.01')
})

test('scheme order WITHOUT a gift card is unchanged: goods on the scheme type, one VAT line', () => {
  const treated = applyEuVatTreatment(payload({ voucher: 'none' }), plan({ voucher: false, kind: 'scheme' }))
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  assert.deepEqual(treated.payload.lines.map((l) => [l.taxType, l.noTaxKind]), [[SCHEME_TYPE, undefined], ['NONE', 'eu-vat-recovery']])
  assert.equal(predictedUntaxedTotal(treated.payload)!.toFixed(2), '119.00')
})

test('a gift card on a non-scheme order is unchanged (route none: payload byte for byte)', () => {
  const input = payload({ voucher: 'plugin' })
  const before = structuredClone(input)
  const treated = applyEuVatTreatment(input, plan({ voucher: true, kind: 'none' }))
  assert.ok(treated.ok)
  assert.deepEqual(treated.payload, before)
})

test('a gift card on an EU B2B zero-rate order stays NONE; the goods line goes to ZERORATEDOUTPUT', () => {
  const treated = applyEuVatTreatment(payload({ voucher: 'plugin' }), plan({ voucher: true, kind: 'b2b' }))
  assert.ok(treated.ok, treated.ok ? '' : treated.reason)
  assert.deepEqual(treated.payload.lines.map((l) => [l.taxType, l.noTaxKind]), [['ZERORATEDOUTPUT', undefined], ['NONE', 'gift-card-no-tax']])
})

test('operatorGiftCardLinesOf: only a goods line settled as a gift card (yes), with no tax rate id and no tax, is marked', async () => {
  mock.module('@/lib/db', { namedExports: { db: {} } })
  const { operatorGiftCardLinesOf } = await import('../../lib/connectors/woocommerce/sync/eu-vat-invoice-treatment')
  const goods = [{ lineId: 1, voucherStrict: 'no' as const }, { lineId: 2, voucherStrict: 'yes' as const }, { lineId: 3, voucherStrict: 'yes' as const }, { lineId: 4, voucherStrict: 'yes' as const }, { lineId: 5, voucherStrict: 'unknown' as const }]
  const lines = [
    { taxForeign: 0, externalTaxRateId: null, externalLineItemId: 1 },
    { taxForeign: 0, externalTaxRateId: null, externalLineItemId: 2 },
    { taxForeign: 3, externalTaxRateId: null, externalLineItemId: 3 },
    { taxForeign: 0, externalTaxRateId: 9, externalLineItemId: 4 },
    { taxForeign: 0, externalTaxRateId: null, externalLineItemId: 5 },
    { taxForeign: 0, externalTaxRateId: null, externalLineItemId: 2, isFeeLine: true },
  ]
  assert.deepEqual(operatorGiftCardLinesOf(lines, goods), [false, true, false, false, false, false])
})
