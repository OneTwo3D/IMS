import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', { namedExports: { db: { product: { findMany: async () => [] } } } })

const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')

import type { WcResolvedRateForDocument } from '@/lib/connectors/woocommerce/sync/order-import'
import { toDecimal } from '@/lib/domain/math/decimal'

const VAT25: WcResolvedRateForDocument = { taxRateId: 'r-25', accountingTaxType: 'OUTPUT2', taxRateValue: 0.25, source: 'mapped' }
const ship = (total_tax: string) => [{ total_tax, taxes: [{ id: 239, total: total_tax }] }]
const NOK_RATE = 13.4

async function resolve(net: number, tax: string, over: Record<string, unknown> = {}) {
  const { resolveWcShippingTaxRate, wcConvertedTaxAllowance } = await orderImport()
  return resolveWcShippingTaxRate({
    shippingNetForeign: net, shippingLines: ship(tax), rateById: new Map([[239, VAT25]]), orderDefault: VAT25, currency: 'NOK',
    convertedTaxAllowance: wcConvertedTaxAllowance('NOK', NOK_RATE), ...over,
  })
}

test('the allowance is half a GBP penny at the order rate plus half an order-currency minor unit', async () => {
  const { wcConvertedTaxAllowance } = await orderImport()
  assert.equal(wcConvertedTaxAllowance('NOK', NOK_RATE)?.toString(), '0.072')
  assert.equal(wcConvertedTaxAllowance('NOK', 0), null)
})

test('shipping tax rounded in GBP and converted resolves to the one rate, marked so the document is pinned', async () => {
  for (const [net, tax] of [[124.34, '31.05'], [124.2, '31.02']] as const) {
    const r = await resolve(net, tax)
    assert.equal(r.resolved, true, `${net}`)
    assert.equal(r.rateValue, 0.25)
    assert.equal(r.convertedRounding, true)
  }
})

test('a gap the conversion cannot explain stays unresolved', async () => {
  assert.equal((await resolve(124.34, '30.95')).resolved, false)
})

test('two different rates inside the allowance are never resolved', async () => {
  const other: WcResolvedRateForDocument = { taxRateId: 'r-other', accountingTaxType: 'OTHER', taxRateValue: 0.25, source: 'mapped' }
  assert.equal((await resolve(124.34, '31.05', { orderDefault: other })).resolved, false)
})

test('a strict match carries no mark, and GBP keeps its tolerance', async () => {
  assert.equal((await resolve(124, '31.00')).convertedRounding, undefined)
  const { wcConvertedTaxAllowance } = await orderImport()
  const gbp = await resolve(10, '2.52', { currency: 'GBP', convertedTaxAllowance: wcConvertedTaxAllowance('GBP', 1) })
  assert.equal(gbp.resolved, false)
})

test('the component check accepts the same gap only where the allowance is given', async () => {
  const { reconcileWcDocumentTax } = await orderImport()
  const component = { label: 'Shipping', netForeign: 124.34, rateValue: 0.25, reportedTaxForeign: '31.05' }
  assert.equal(reconcileWcDocumentTax([component], 'NOK').reconciles, false)
  assert.equal(reconcileWcDocumentTax([{ ...component, allowanceForeign: toDecimal('0.072') }], 'NOK').reconciles, true)
})
