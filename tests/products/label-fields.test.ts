import assert from 'node:assert/strict'
import test from 'node:test'
import { readWcLabelFields } from '@/lib/connectors/woocommerce/sync/label-attributes'
import { labelCountryName } from '@/lib/products/label-origin'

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
