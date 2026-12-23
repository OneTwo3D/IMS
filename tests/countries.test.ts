import assert from 'node:assert/strict'
import test from 'node:test'
import * as countriesNs from '../lib/countries.ts'

const countries = 'default' in countriesNs
  ? countriesNs.default as typeof import('../lib/countries.ts')
  : countriesNs

test('DEFAULT_COUNTRY_OF_ORIGIN is a valid ISO that renders as China', () => {
  assert.equal(countries.DEFAULT_COUNTRY_OF_ORIGIN, 'CN')
  assert.equal(countries.countryName(countries.DEFAULT_COUNTRY_OF_ORIGIN), 'China')
  assert.equal(countries.formatCountryDisplay(countries.DEFAULT_COUNTRY_OF_ORIGIN), 'China')
})

test('defaultCountryOfOriginLabel renders the sent-fallback for an unset origin (o3d-vj5)', () => {
  // The UI shows this for a blank origin so display == what customs/WMS actually send
  // (countryOfOrigin ?? DEFAULT_COUNTRY_OF_ORIGIN). Stays in sync with the constant.
  assert.equal(
    countries.defaultCountryOfOriginLabel(),
    `${countries.countryName(countries.DEFAULT_COUNTRY_OF_ORIGIN)} (${countries.DEFAULT_COUNTRY_OF_ORIGIN})`,
  )
  assert.equal(countries.defaultCountryOfOriginLabel(), 'China (CN)')
})

test('toIsoCountryCode recognises the common names of Macao, Palestine and Türkiye', () => {
  const expected: Record<string, string> = {
    Macao: 'MO', Macau: 'MO', 'MACAU SAR': 'MO', 'Macao SAR China': 'MO',
    Palestine: 'PS', 'State of Palestine': 'PS', 'Palestinian Territories': 'PS',
    'Türkiye': 'TR', 'TÜRKİYE': 'TR', Turkiye: 'TR', Turkey: 'TR',
    ['Türkiye'.normalize('NFD')]: 'TR',
  }
  for (const [name, code] of Object.entries(expected)) assert.equal(countries.toIsoCountryCode(name), code, name)
  assert.equal(countries.formatCountryDisplay('Macau'), 'Macao SAR China')
  assert.equal(countries.toIsoCountryCode('Macedonia Palestine'), null)
})
