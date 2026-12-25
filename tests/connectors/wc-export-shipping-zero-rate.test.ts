import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', {
  namedExports: { db: { product: { findMany: async () => [] } } },
})

const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')

import type { WcResolvedRateForDocument } from '@/lib/connectors/woocommerce/sync/order-import'
import { isExportDestination, pickExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'

/** Untaxed shipping on an order with two active 0% rates: "Taxes & Duties" (NONE) and "Zero Rated (0%)" (ZERORATEDOUTPUT). */
const TAXES_AND_DUTIES: WcResolvedRateForDocument = { taxRateId: 'r-duties', accountingTaxType: 'NONE', taxRateValue: 0, source: 'mapped' }
const ZERO_RATED: WcResolvedRateForDocument = { taxRateId: 'r-zero', accountingTaxType: 'ZERORATEDOUTPUT', taxRateValue: 0, source: 'mapped' }
const RATE_BY_ID = new Map<number, WcResolvedRateForDocument>([[182, TAXES_AND_DUTIES], [9, ZERO_RATED]])

const untaxedShipping = (taxes: Array<{ id: number; total: string }>) => [{ total_tax: '0.00', taxes }]
const base = { shippingNetForeign: 25, rateById: RATE_BY_ID, currency: 'USD' }

test('US order, untaxed shipping naming both 0% rates: ZERORATEDOUTPUT', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const r = resolveWcShippingTaxRate({ ...base, shippingLines: untaxedShipping([{ id: 182, total: '0.00' }, { id: 9, total: '0.00' }]), orderDefault: TAXES_AND_DUTIES, exportZeroRate: ZERO_RATED })
  assert.equal(r.resolved, true)
  assert.equal(r.taxType, 'ZERORATEDOUTPUT')
  assert.equal(r.taxRateId, 'r-zero')
})

test('US order, shipping line with no WooCommerce tax rate and a NONE order default: ZERORATEDOUTPUT', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const r = resolveWcShippingTaxRate({ ...base, shippingLines: untaxedShipping([]), orderDefault: TAXES_AND_DUTIES, exportZeroRate: ZERO_RATED })
  assert.equal(r.resolved, true)
  assert.equal(r.taxType, 'ZERORATEDOUTPUT')
  assert.equal(r.taxRateId, 'r-zero')
})

test('an unnamed export type takes an untaxed 0% tie only; a tie with a taxed rate, and taxed shipping, stay held', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const sole = { ...ZERO_RATED, soleEligible: true }
  const EXEMPT: WcResolvedRateForDocument = { taxRateId: 'r-exempt', accountingTaxType: 'EXEMPTOUTPUT', taxRateValue: 0, source: 'mapped' }
  const REDUCED: WcResolvedRateForDocument = { taxRateId: 'r-5', accountingTaxType: 'RRINPUT', taxRateValue: 0.05, source: 'mapped' }
  const lines = untaxedShipping([{ id: 182, total: '0.00' }, { id: 10, total: '0.00' }])
  const zeroTie = new Map([[182, TAXES_AND_DUTIES], [10, EXEMPT]])
  assert.equal(resolveWcShippingTaxRate({ ...base, rateById: zeroTie, shippingLines: lines, orderDefault: TAXES_AND_DUTIES, exportZeroRate: sole }).taxType, 'ZERORATEDOUTPUT')
  // A net so small that 5% also "reproduces" no tax: not a tie between 0% rates.
  assert.equal(resolveWcShippingTaxRate({ ...base, shippingNetForeign: 0.1, rateById: new Map([[182, TAXES_AND_DUTIES], [10, REDUCED]]), shippingLines: lines, orderDefault: TAXES_AND_DUTIES, exportZeroRate: sole }).resolved, false)
  const taxed = [{ total_tax: '2.00', taxes: [{ id: 182, total: '2.00' }, { id: 10, total: '0.00' }] }]
  assert.equal(resolveWcShippingTaxRate({ ...base, rateById: zeroTie, shippingLines: taxed, orderDefault: TAXES_AND_DUTIES, exportZeroRate: sole }).resolved, false)
})

test('US order whose shipping names only one rate keeps that rate', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const r = resolveWcShippingTaxRate({ ...base, shippingLines: untaxedShipping([{ id: 182, total: '0.00' }]), orderDefault: TAXES_AND_DUTIES, exportZeroRate: ZERO_RATED })
  assert.equal(r.taxType, 'NONE')
})

test('US order with taxed shipping is not touched', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const OUTPUT2: WcResolvedRateForDocument = { taxRateId: 'r-20', accountingTaxType: 'OUTPUT2', taxRateValue: 0.2, source: 'mapped' }
  const r = resolveWcShippingTaxRate({ shippingNetForeign: 10, currency: 'USD', rateById: new Map([[1, OUTPUT2]]), shippingLines: [{ total_tax: '2.00', taxes: [{ id: 1, total: '2.00' }] }], orderDefault: OUTPUT2, exportZeroRate: ZERO_RATED })
  assert.equal(r.taxType, 'OUTPUT2')
})

test('UK order: unchanged (no export rate supplied; ambiguous stays unresolved, default stays the default)', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const tie = resolveWcShippingTaxRate({ ...base, currency: 'GBP', shippingLines: untaxedShipping([{ id: 182, total: '0.00' }, { id: 9, total: '0.00' }]), orderDefault: TAXES_AND_DUTIES })
  assert.equal(tie.resolved, false)
  const none = resolveWcShippingTaxRate({ ...base, currency: 'GBP', shippingLines: untaxedShipping([]), orderDefault: TAXES_AND_DUTIES })
  assert.equal(none.taxType, 'NONE')
})

test('EU order: unchanged (no export rate supplied)', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const tie = resolveWcShippingTaxRate({ ...base, currency: 'EUR', shippingLines: untaxedShipping([{ id: 182, total: '0.00' }, { id: 9, total: '0.00' }]), orderDefault: ZERO_RATED })
  assert.equal(tie.resolved, false)
  const none = resolveWcShippingTaxRate({ ...base, currency: 'EUR', shippingLines: untaxedShipping([]), orderDefault: TAXES_AND_DUTIES })
  assert.equal(none.taxType, 'NONE')
})

test('isExportDestination: outside UK and EU only', () => {
  for (const c of ['US', 'us', 'AU', 'CH', 'NO', 'CA']) assert.equal(isExportDestination(c), true, c)
  for (const c of ['GB', 'UK', 'JE', 'IM', 'FR', 'DE', 'IE', 'EL', 'GR', 'SE', '', null, undefined, 'USA']) assert.equal(isExportDestination(c), false, String(c))
})

test('pickExportZeroRate: only an active non-reverse-charge 0% ZERORATEDOUTPUT rate, global first', () => {
  const row = (o: Partial<{ id: string; rate: number; accountingTaxType: string | null; reverseCharge: boolean; active: boolean; countryCode: string | null }>) => ({ id: 'a', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false, active: true, countryCode: null, ...o })
  assert.equal(pickExportZeroRate([row({ id: 'n', accountingTaxType: 'NONE' }), row({ id: 'x', active: false }), row({ id: 'p', rate: 0.2 })]), null)
  assert.equal(pickExportZeroRate([row({ id: 'z', countryCode: 'DE' }), row({ id: 'b', countryCode: 'GB' }), row({ id: 'g' })])?.id, 'g')
  assert.equal(pickExportZeroRate([row({ id: 'z', countryCode: 'DE' }), row({ id: 'b', countryCode: 'GB' })])?.id, 'b')
})
