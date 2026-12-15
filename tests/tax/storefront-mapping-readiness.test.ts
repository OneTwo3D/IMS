import assert from 'node:assert/strict'
import test from 'node:test'

import { CHECK_CATALOGUE } from '../../lib/ops/readiness-gate-constants.ts'
import {
  STOREFRONT_MAPPING_FINDINGS,
  assessStorefrontTaxMappings,
  readStorefrontTaxMappingInput,
  storefrontMappingCheckResult,
  type MappingFact,
  type MappingRateFact,
  type StorefrontMappingInput,
} from '../../lib/tax/storefront-mapping-readiness.ts'

/**
 * The go-live check over storefront tax-rate mappings: every row must be adopted by the configured store and name an ACTIVE, not re-key-replaced IMS rate.
 * Each arm has a `[mutation: ...]` line: the change that turns it red.
 */
const STORE = 'https://store.example'
const rate = (id: string, name: string, over: Partial<MappingRateFact> = {}): MappingRateFact => ({ id, name, active: true, replacedById: null, accountingTaxType: 'OUTPUT2', usedFor: 'BOTH', reverseCharge: false, ...over })
const map = (woo: string, taxRateId: string, over: Partial<MappingFact> = {}): MappingFact => ({ externalTaxRateId: woo, externalName: `Woo ${woo}`, externalCountry: 'GB', externalRatePct: '20.0000', storeIdentity: STORE, taxRateId, ...over })
const input = (mappings: MappingFact[], rates: MappingRateFact[], storeIdentity: string | null = STORE): StorefrontMappingInput => ({ storeIdentity, mappings, rates })
const codes = (i: StorefrontMappingInput) => assessStorefrontTaxMappings(i).findings.map((f) => `${f.externalTaxRateId}:${f.code}`)

// [mutation: the storeIdentity === null arm removed -> the unadopted arms go green]
test('an adopted mapping to an active rate is fine; no mapping at all is a pass', () => {
  assert.deepEqual(codes(input([map('1', 'a')], [rate('a', 'UK VAT')])), [])
  const none = storefrontMappingCheckResult(input([], []))
  assert.equal(none.kind, 'pass')
})

test('the stage state: unadopted AND pointing at an inactive rate are both listed, with the active rate of the same Xero type as the candidate', () => {
  const rates = [rate('old', 'UK Standard Rate (20%)', { active: false }), rate('new', 'UK VAT'), rate('zero', 'Zero Rated (0%)', { accountingTaxType: 'ZERORATEDOUTPUT' }), rate('zero-old', 'Zero Rated VAT', { active: false, accountingTaxType: 'ZERORATEDOUTPUT' })]
  const i = input([map('112', 'old', { storeIdentity: null }), map('150', 'zero-old', { storeIdentity: null })], rates)
  assert.deepEqual(codes(i), ['112:MAPPING_NOT_ADOPTED', '112:IMS_RATE_INACTIVE', '150:MAPPING_NOT_ADOPTED', '150:IMS_RATE_INACTIVE'])
  const first = assessStorefrontTaxMappings(i).findings[0]!
  assert.deepEqual(first.candidates, ['UK VAT [new]'])
  assert.equal(first.imsRate, 'UK Standard Rate (20%) [old]')
})

// [mutation: the replacedById test dropped -> a reactivated replaced rate passes]
test('an active but re-key-replaced rate, a missing rate, another store and no configured store are each a finding', () => {
  const rates = [rate('r', 'Replaced', { replacedById: 'x' }), rate('ok', 'UK VAT')]
  assert.deepEqual(codes(input([map('1', 'r'), map('2', 'gone'), map('3', 'ok', { storeIdentity: 'https://other.example' })], rates)), ['1:IMS_RATE_REPLACED', '2:IMS_RATE_MISSING', '3:MAPPING_OTHER_STORE'])
  assert.deepEqual(codes(input([map('1', 'ok')], rates, null)), ['1:STORE_NOT_IDENTIFIED'])
})

test('candidates never include inactive, replaced, purchase-only, reverse-charge or other-type rates', () => {
  const rates = [rate('old', 'Old', { active: false }), rate('p', 'Purch', { usedFor: 'PURCHASE' }), rate('rc', 'RC', { reverseCharge: true }), rate('rep', 'Rep', { replacedById: 'z' }), rate('t', 'Other', { accountingTaxType: 'TAX001' }), rate('good', 'Good')]
  assert.deepEqual(assessStorefrontTaxMappings(input([map('1', 'old')], rates)).findings[0]!.candidates, ['Good [good]'])
})

test('the gate result fails with EVERY row listed (not a top-N) and names the fix commands', () => {
  const rates = [rate('old', 'Old', { active: false })]
  const many = Array.from({ length: 40 }, (_, n) => map(String(100 + n), 'old', { storeIdentity: null }))
  const result = storefrontMappingCheckResult(input(many, rates))
  assert.equal(result.kind, 'fail')
  if (result.kind !== 'fail') return
  assert.equal(result.reasons.length, 1 + 80)
  assert.match(result.reasons[0]!, /40 of 40 storefront tax-rate mapping\(s\)/)
  assert.match(result.reasons[0]!, /tax:mapping-repoint/)
  assert.match(result.reasons[0]!, /woo:tax-plan -- --adopt/)
})

test('a fully good set passes with the count', () => {
  const result = storefrontMappingCheckResult(input([map('1', 'a'), map('2', 'a')], [rate('a', 'UK VAT')]))
  assert.equal(result.kind, 'pass')
  if (result.kind === 'pass') assert.match(result.summary, /2 storefront/)
})

test('the reader maps the database rows (Decimal to text) and only asks for the woocommerce connector', async () => {
  let asked: unknown = null
  const client = {
    shoppingTaxRateMapping: { findMany: async (args: unknown) => { asked = args; return [{ externalTaxRateId: '9', externalName: 'n', externalCountry: 'GB', externalRatePct: { toString: () => '20' }, storeIdentity: null, taxRateId: 'a' }] } },
    taxRate: { findMany: async () => [rate('a', 'A')] },
  }
  const got = await readStorefrontTaxMappingInput(client, STORE)
  assert.deepEqual(asked, { where: { connector: 'woocommerce' } })
  assert.equal(got.mappings[0]!.externalRatePct, '20')
  assert.equal(got.storeIdentity, STORE)
})

test('the catalogue requires the check at P1 and P2, lists it at P0, and every finding code has words', () => {
  const def = CHECK_CATALOGUE.find((d) => d.id === 'storefront-tax-mappings')!
  assert.deepEqual(def.requirement, { P0: 'listed-only', P1: 'required', P2: 'required' })
  for (const code of Object.keys(STOREFRONT_MAPPING_FINDINGS)) assert.ok(STOREFRONT_MAPPING_FINDINGS[code as keyof typeof STOREFRONT_MAPPING_FINDINGS].length > 10)
})
