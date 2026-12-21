import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildStoreRateRows,
  createStoreMappingSchema,
  deleteStoreMappingSchema,
  mappingTargetRefusal,
  repointStoreMappingSchema,
  type StoreMappingLite,
} from '../../lib/tax/store-rate-mapping.ts'
import { toStoreRateLite } from '../../lib/connectors/woocommerce/tax-rate-list.ts'

const mapping = (id: string, over: Partial<StoreMappingLite> = {}): StoreMappingLite => ({
  id: `m${id}`, externalTaxRateId: id, externalName: `Rate ${id}`, externalCountry: 'GB', externalRatePct: 20, externalClass: null, taxRateId: 'uk', taxRateName: 'UK VAT', ...over,
})

test('rows merge the store list with the mappings, one row per id, and keep a mapping the store no longer lists', () => {
  const rows = buildStoreRateRows(
    [{ externalTaxRateId: '112', name: 'UK VAT 20%', country: 'GB', ratePct: 20, taxClass: null }, { externalTaxRateId: '139', name: 'Zero Rate', country: 'GB', ratePct: 0, taxClass: 'zero-rate' }],
    [mapping('112'), mapping('7', { externalName: 'Old rate', externalCountry: 'DE' })],
  )
  const byId = Object.fromEntries(rows.map((r) => [r.externalTaxRateId, r]))
  assert.equal(byId['112']!.source, 'store')
  assert.equal(byId['112']!.mapping?.taxRateId, 'uk')
  assert.equal(byId['139']!.mapping, null, 'an unmapped store rate has no mapping')
  assert.equal(byId['7']!.source, 'mapping-only')
  assert.equal(byId['7']!.name, 'Old rate')
  assert.equal(rows.length, 3)
})

test('an unreadable store (empty list) still shows every mapping', () => {
  assert.equal(buildStoreRateRows([], [mapping('1'), mapping('2')]).length, 2)
})

test('rows sort by country, then label', () => {
  const rows = buildStoreRateRows(
    [{ externalTaxRateId: '2', name: 'B', country: 'GB', ratePct: 1, taxClass: null }, { externalTaxRateId: '1', name: 'A', country: 'GB', ratePct: 1, taxClass: null }, { externalTaxRateId: '3', name: 'Z', country: 'DE', ratePct: 1, taxClass: null }],
    [],
  )
  assert.deepEqual(rows.map((r) => r.externalTaxRateId), ['3', '1', '2'])
})

// [mutation: a refusal arm removed -> that expectation fails]
test('a mapping target must exist, be active, not be replaced and be sales-capable', () => {
  const ok = { id: 'a', active: true, replacedById: null, usedFor: 'BOTH', reverseCharge: false }
  assert.equal(mappingTargetRefusal(ok), null)
  assert.equal(mappingTargetRefusal({ ...ok, usedFor: 'SALES' }), null)
  assert.match(mappingTargetRefusal(null)!, /does not exist/)
  assert.match(mappingTargetRefusal({ ...ok, active: false })!, /inactive/)
  assert.match(mappingTargetRefusal({ ...ok, replacedById: 'b' })!, /replaced/)
  assert.match(mappingTargetRefusal({ ...ok, usedFor: 'PURCHASE' })!, /purchases only/)
  assert.match(mappingTargetRefusal({ ...ok, reverseCharge: true })!, /purchases only/)
})

test('the create input is validated strictly and normalised', () => {
  const good = createStoreMappingSchema.parse({ externalTaxRateId: ' 112 ', externalName: ' UK VAT 20% ', externalCountry: 'gb', externalRatePct: 20, taxRateId: 'uk' })
  assert.deepEqual(good, { externalTaxRateId: '112', externalName: 'UK VAT 20%', externalCountry: 'GB', externalRatePct: 20, externalClass: null, taxRateId: 'uk' })
  assert.equal(createStoreMappingSchema.parse({ externalTaxRateId: '5', externalName: 'x', taxRateId: 'uk' }).externalRatePct, 0)
  for (const bad of [
    { externalTaxRateId: '0', externalName: 'x', taxRateId: 'uk' },
    { externalTaxRateId: '12a', externalName: 'x', taxRateId: 'uk' },
    { externalTaxRateId: '-3', externalName: 'x', taxRateId: 'uk' },
    { externalTaxRateId: '', externalName: 'x', taxRateId: 'uk' },
    { externalTaxRateId: '1', externalName: '  ', taxRateId: 'uk' },
    { externalTaxRateId: '1', externalName: 'x', taxRateId: '' },
    { externalTaxRateId: '1', externalName: 'x', taxRateId: 'uk', externalRatePct: 101 },
    { externalTaxRateId: '1', externalName: 'x', taxRateId: 'uk', externalRatePct: Number.NaN },
  ]) assert.equal(createStoreMappingSchema.safeParse(bad).success, false, JSON.stringify(bad))
  assert.equal(repointStoreMappingSchema.safeParse({ externalTaxRateId: 'abc', taxRateId: 'uk' }).success, false)
  assert.equal(deleteStoreMappingSchema.safeParse({ id: '' }).success, false)
})

test('a WooCommerce /taxes row becomes a list row (blank name falls back to class and country)', () => {
  assert.deepEqual(toStoreRateLite({ id: 112, country: 'GB', rate: '20.0000', name: 'UK VAT 20%', class: '' }), { externalTaxRateId: '112', name: 'UK VAT 20%', country: 'GB', ratePct: 20, taxClass: null })
  assert.equal(toStoreRateLite({ id: 9, country: '', rate: '', name: '  ', class: 'zero-rate' }).name, 'zero-rate (ALL)')
})
