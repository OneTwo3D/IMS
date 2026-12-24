import assert from 'node:assert/strict'
import { test } from 'node:test'

import { regionOf, type Region } from '@/lib/domain/cart/comparison/region'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'

const of = (shippingCountry: string | null, vatExempt = false) => regionOf({ shippingCountry, vatExempt })

test('GB, IM, JE and GG are GB; US, CH and NO are their own, exempt or not', () => {
  for (const exempt of [false, true]) {
    for (const country of ['GB', 'IM', 'JE', 'GG', ' gb ']) assert.equal(of(country, exempt), 'GB', country)
    for (const country of ['US', 'CH', 'NO'] as Region[]) assert.equal(of(country, exempt), country, country)
  }
})

test('an EU-27 country is private unless exempt', () => {
  assert.equal(EU27.size, 27)
  for (const country of EU27) {
    assert.equal(of(country), 'EU_PRIVATE', country)
    assert.equal(of(country, true), 'EU_BUSINESS', country)
    assert.equal(of(country.toLowerCase()), 'EU_PRIVATE', country)
  }
})

test('everything else, Monaco and no country are OTHER', () => {
  for (const country of ['MC', 'CA', 'AU', 'UK', 'XI', 'Germany', '', '  ', null]) {
    assert.equal(of(country), 'OTHER', String(country))
    assert.equal(of(country, true), 'OTHER', String(country))
  }
})
