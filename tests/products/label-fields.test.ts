import assert from 'node:assert/strict'
import test from 'node:test'
import { readWcLabelFields } from '@/lib/connectors/woocommerce/sync/label-attributes'
import { labelCountryName, labelOriginName, originSummary } from '@/lib/products/label-origin'

test('a label never states a guessed origin', () => {
  assert.equal(labelCountryName('CN', true), null)
  assert.equal(labelCountryName('GB', true), null)
  assert.equal(labelCountryName('CN', null), null)
  assert.equal(labelCountryName('CN', false), 'China')
  assert.equal(labelCountryName('GB', null), 'United Kingdom')
  assert.equal(labelCountryName(null, false), null)
  assert.equal(labelCountryName('not a country', false), null)
})

test('manufacturer attributes: by slug, else by name; cleared only by a complete answer', () => {
  const attribute = (name: string, slug: string | undefined, ...options: string[]) => ({ name, slug, options })
  assert.deepEqual(
    readWcLabelFields([attribute('Maker', 'pa_manufacturer', 'Acme &amp; Sons'), attribute('Town', 'pa_manufacturer-city', ' Brno ')]),
    { manufacturer: 'Acme & Sons', manufacturerCity: 'Brno' },
  )
  assert.deepEqual(
    readWcLabelFields([attribute('Manufacturer', undefined, 'Acme'), attribute('Manufacturer City', undefined, 'Brno')]),
    { manufacturer: 'Acme', manufacturerCity: 'Brno' },
  )
  assert.deepEqual(readWcLabelFields([{ name: 'Manufacturer', slug: 'pa_manufacturer', option: 'Acme' }]), { manufacturer: 'Acme', manufacturerCity: null })
  // Another attribute that only shares the name is not read.
  assert.deepEqual(readWcLabelFields([attribute('Manufacturer', 'pa_brand', 'Acme')]), { manufacturer: null, manufacturerCity: null })
  assert.deepEqual(readWcLabelFields([]), { manufacturer: null, manufacturerCity: null })
  assert.deepEqual(readWcLabelFields(undefined), {})
  assert.deepEqual(readWcLabelFields(null), {})
})

test('the product page shows the origin that will print, the parent\'s where the variant has none', () => {
  const stand = { countryOfOrigin: 'CN', countryOfOriginStandIn: true }
  const germany = { countryOfOrigin: 'DE', countryOfOriginStandIn: false }
  assert.equal(labelOriginName(stand, germany), 'Germany')
  assert.equal(labelOriginName(germany, stand), 'Germany')
  assert.equal(labelOriginName(stand, stand), null)
  assert.equal(labelOriginName(stand, null), null)
  assert.equal(originSummary('CN', true, 'Germany'), 'CN (labels print Germany, from the parent)')
  assert.equal(originSummary(null, null, 'Germany'), '(labels print Germany, from the parent)')
  assert.equal(originSummary('DE', false, 'Germany'), 'DE')
  assert.equal(originSummary('CN', true, null), 'CN (not printed on labels)')
  assert.equal(originSummary(null, null, null), null)
})
