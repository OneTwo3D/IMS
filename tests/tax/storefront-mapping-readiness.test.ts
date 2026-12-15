import assert from 'node:assert/strict'
import test from 'node:test'

import { CHECK_CATALOGUE } from '../../lib/ops/readiness-gate-constants.ts'
import { storeIdentityFromUrl } from '../../lib/tax/storefront-mapping-readiness-read.ts'
import {
  STOREFRONT_MAPPING_FINDINGS,
  differingRateField,
  pickImportTarget,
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
  const none = storefrontMappingCheckResult(input([], [], null))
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
    wooTaxRateWrite: { findMany: async () => [{ kind: 'CREATE', wooTaxRateId: '7' }, { kind: 'DELETE', wooTaxRateId: '7' }, { kind: 'UPDATE', wooTaxRateId: '8' }, { kind: 'DELETE', wooTaxRateId: '8' }, { kind: 'CREATE', wooTaxRateId: '8' }] },
  }
  const got = await readStorefrontTaxMappingInput(client, STORE)
  assert.deepEqual(asked, { where: { connector: 'woocommerce' } })
  assert.equal(got.mappings[0]!.externalRatePct, '20')
  assert.equal(got.storeIdentity, STORE)
  assert.deepEqual(got.writerDeleted, ['7'], 'only a rate whose LATEST applied record is a DELETE')
})

test('the catalogue requires the check at P1 and P2, lists it at P0, and every finding code has words', () => {
  const def = CHECK_CATALOGUE.find((d) => d.id === 'storefront-tax-mappings')!
  assert.deepEqual(def.requirement, { P0: 'listed-only', P1: 'required', P2: 'required' })
  for (const code of Object.keys(STOREFRONT_MAPPING_FINDINGS)) assert.ok(STOREFRONT_MAPPING_FINDINGS[code as keyof typeof STOREFRONT_MAPPING_FINDINGS].length > 10)
})

test('active rates invoices cannot post on are findings: purchase-only, reverse charge, no Xero type', () => {
  const rates = [rate('p', 'P', { usedFor: 'PURCHASE' }), rate('rc', 'RC', { reverseCharge: true }), rate('n', 'N', { accountingTaxType: null }), rate('ok', 'OK')]
  assert.deepEqual(codes(input([map('1', 'p'), map('2', 'rc'), map('3', 'n'), map('4', 'ok')], rates)), ['1:IMS_RATE_NOT_FOR_SALES', '2:IMS_RATE_NOT_FOR_SALES', '3:IMS_RATE_NO_TAX_TYPE'])
})

test('a configured store with NO mappings fails; no store and no mappings passes', () => {
  assert.deepEqual(codes(input([], [])), ['-:STORE_HAS_NO_MAPPINGS'])
  assert.equal(storefrontMappingCheckResult(input([], [])).kind, 'fail')
  assert.equal(storefrontMappingCheckResult(input([], [], null)).kind, 'pass')
})

test('a replaced rate\'s candidates are judged at the END of its chain, so the replacement is offered', () => {
  const rates = [rate('old', 'Old', { active: false, replacedById: 'new', accountingTaxType: 'TAX005' }), rate('new', 'New', { accountingTaxType: 'TAX031' }), rate('x', 'X', { accountingTaxType: 'TAX005' })]
  const f = assessStorefrontTaxMappings(input([map('1', 'old')], rates)).findings.find((x) => x.code === 'IMS_RATE_REPLACED')!
  assert.deepEqual(f.candidates, ['New [new]'])
})

test('the fail text names the remedy for rows adoption cannot reach (writer-kept accepted, otherwise delete on Sync after checking)', () => {
  const r = storefrontMappingCheckResult(input([map('1', 'gone', { storeIdentity: null })], []))
  assert.ok(r.kind === 'fail' && /Sync > Tax Rates/.test(r.reasons[0]!) && /DELETE record/.test(r.reasons[0]!))
})

test('differingRateField names the first differing field; pickImportTarget applies the import filter', () => {
  const a = rate('a', 'A', { rate: '0.2000', countryCode: null })
  assert.equal(differingRateField(a, rate('b', 'B', { rate: '0.2000', countryCode: null })), null)
  assert.equal(differingRateField(a, rate('b', 'B', { rate: '0.1000', countryCode: null })), 'percentage')
  assert.equal(differingRateField(a, rate('b', 'B', { accountingTaxType: 'X' })), 'Xero tax type')
  const wc = { ratePct: 20, country: 'GB' }
  const list = [rate('inactive', 'V', { rate: '0.2000', active: false }), rate('purch', 'V', { rate: '0.2000', usedFor: 'PURCHASE' }), rate('rc', 'V', { rate: '0.2000', reverseCharge: true }), rate('notype', 'V', { rate: '0.2000', accountingTaxType: null }), rate('pct', 'V', { rate: '0.0500' }), rate('ie', 'V', { rate: '0.2000', countryCode: 'IE' }), rate('good', 'V', { rate: '0.2000', countryCode: 'GB' })]
  assert.equal(pickImportTarget(list, wc)?.id, 'good')
  assert.equal(pickImportTarget(list.slice(0, 6), wc), null)
})

test('the store identity is read from wc_url alone, normalised as the adoption does; an invalid URL throws (unreadable), none is null', () => {
  assert.equal(storeIdentityFromUrl(undefined), null)
  assert.equal(storeIdentityFromUrl('  '), null)
  assert.equal(storeIdentityFromUrl('https://Shop.Example.com/'), 'https://shop.example.com')
  assert.throws(() => storeIdentityFromUrl('not a url'))
})

test('a row the Woo tax writer kept when it deleted the store rate (unadopted, latest applied record DELETE) is accepted; the same row without the record, or adopted-looking drift, is not', () => {
  const rates = [rate('old', 'Old', { active: false })]
  const kept = map('9', 'old', { storeIdentity: null })
  assert.deepEqual(codes({ ...input([kept], rates), writerDeleted: ['9'] }), [])
  assert.ok(codes(input([kept], rates)).length > 0)
  assert.deepEqual(codes({ ...input([map('9', 'old', { storeIdentity: null })], rates), writerDeleted: ['10'] }).length > 0, true)
})

test('a mapping whose recorded store percentage or country disagrees with its IMS rate is a finding (UK = GB, a global IMS rate matches any country, compound rates are exempt)', () => {
  const r20 = rate('r20', 'VAT 20', { rate: '0.2000', countryCode: 'GB' })
  assert.deepEqual(codes(input([map('1', 'r20', { externalRatePct: '19.0000', externalCountry: 'DE' })], [r20])), ['1:IMS_RATE_DIFFERS_FROM_STORE_RATE'])
  assert.deepEqual(codes(input([map('1', 'r20', { externalRatePct: '20.0000', externalCountry: 'DE' })], [r20])), ['1:IMS_RATE_DIFFERS_FROM_STORE_RATE'], 'country')
  assert.deepEqual(codes(input([map('1', 'r20', { externalRatePct: '20.0000', externalCountry: 'UK' })], [r20])), [])
  assert.deepEqual(codes(input([map('1', 'g', { externalRatePct: '20.0000', externalCountry: 'DE' })], [rate('g', 'G', { rate: '0.2000', countryCode: null })])), [])
  assert.deepEqual(codes(input([map('1', 'c', { externalRatePct: '19.0000' })], [rate('c', 'C', { rate: '0.2000', isCompound: true })])), [])
})
