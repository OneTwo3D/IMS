import assert from 'node:assert/strict'
import test from 'node:test'

import type { CouponFact } from '@/lib/domain/cart/quote/types'
import { liveCouponsSource, liveQuoteDeps, type LiveQuoteSeams } from '@/lib/domain/cart/quote/live-deps'
import { parseEuFeeSettings } from '@/lib/domain/cart/quote/steps/duty-fees'
import { fixedDuty, fixedShipping } from '@/lib/domain/cart/providers/test-providers'

const STORED = {
  cart_duty_ddp_countries: '', cart_duty_transport_mode: 'freight', cart_duty_preferential_rates: 'false', cart_duty_include_handling: 'true',
  cart_eu_fee_settings: '{}',
}
const unused = async (): Promise<never> => { throw new Error('not called') }
const shop = { catalogue: unused, rules: unused, coupons: unused, roles: unused, balances: { balances: unused } }
const seams = (stored: Record<string, string> = STORED, seen: [string, unknown][] = []): LiveQuoteSeams => ({
  shop: () => shop,
  shipping: (options) => { seen.push(['shipping', options]); return fixedShipping([]) },
  duty: (options) => { seen.push(['duty', options]); return fixedDuty({ state: 'none', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }) },
  stored: async () => new Map(Object.entries(stored)),
})

test('liveQuoteDeps hands useDailyBudget to both providers', async () => {
  for (const useDailyBudget of [true, false]) {
    const seen: [string, unknown][] = []
    await liveQuoteDeps({ useDailyBudget }, seams(STORED, seen))
    assert.deepEqual(seen, [['shipping', { useDailyBudget }], ['duty', { useDailyBudget }]])
  }
})

test('the live sources take the stored duty and EU fee settings, and the live identifier check', async () => {
  const deps = await liveQuoteDeps({ useDailyBudget: true }, seams({ ...STORED, cart_eu_fee_settings: '{"uhfOverThreshold":"dutify","uhfEffective":"2026-11-01T00:00:00Z"}' }))
  assert.deepEqual(await deps.dutyConfig?.(), { ddpCountries: [], includeHandling: true, transportMode: 'freight', preferentialRates: false, exportCountry: 'GB' })
  assert.deepEqual(await deps.euFeeConfig?.(), { uhfOverThreshold: 'dutify', uhfEffective: new Date('2026-11-01T00:00:00Z') })
  // The live check: a number of a bad format is judged without a call.
  assert.deepEqual(await deps.businessIds.check({ country: 'DE', vatNumber: 'DE1', eori: null }), { state: 'invalid' })
  const given = { check: async () => ({ state: 'unavailable' as const }) }
  assert.equal((await liveQuoteDeps({ useDailyBudget: true }, { ...seams(STORED), businessIds: given })).businessIds, given)
  assert.equal(deps.overrides, undefined)
  assert.equal(deps.catalogue, shop.catalogue)
})

test('a fee or duty setting that is not stored, or cannot be used, refuses and is named: never a default or a test value', async () => {
  for (const key of Object.keys(STORED)) {
    const without: Record<string, string> = { ...STORED }
    delete without[key]
    await assert.rejects(liveQuoteDeps({ useDailyBudget: true }, seams(without)), { setting: key }, key)
  }
  for (const [key, value] of [['cart_duty_ddp_countries', 'Norway'], ['cart_duty_transport_mode', 'pigeon'], ['cart_duty_include_handling', 'yes'], ['cart_duty_preferential_rates', '1'], ['cart_eu_fee_settings', '{"dutyPerUnit":3}']]) {
    await assert.rejects(liveQuoteDeps({ useDailyBudget: true }, seams({ ...STORED, [key!]: value! })), { setting: key }, key)
  }
})

test('the EU fee settings parser takes an object of the module settings only', () => {
  assert.deepEqual(parseEuFeeSettings('{}'), { ok: true, value: {} })
  assert.deepEqual(parseEuFeeSettings('{"thresholdEur":"150","dutyEnabled":false}'), { ok: true, value: { thresholdEur: '150', dutyEnabled: false } })
  for (const raw of ['', 'x', '[]', 'null', '"a"', '{"misspelt":"1"}', '{"dutyPerUnit":3}', '{"uhfEffective":"2026-02-30"}', '{"uhfEffective":"soon"}', '{"uhfEffective":1}', '{"__proto__":{"dutyPerUnit":"1"}}']) {
    assert.deepEqual(parseEuFeeSettings(raw), { ok: false }, raw)
  }
})

const maps = async () => ({ productIdByExternal: new Map<string, string>(), categoryIdByExternal: new Map<string, string>(), sellableProductIds: new Set<string>() })
const port = { get: unused } as never

test('the live coupon source throws where the shop cannot be read, and passes a coupon it cannot price through', async () => {
  const unreadable = liveCouponsSource(port, maps, async () => ({ ok: false, reason: 'unreachable:0' }) as never)
  await assert.rejects(unreadable(['A']))
  const noMaps = liveCouponsSource(port, unused, async () => ({ ok: true, value: [null] }) as never)
  await assert.rejects(noMaps(['A']))
  const odd = liveCouponsSource(port, maps, async () => ({ ok: true, value: [null, { discount_type: 'something_else' }] }) as never)
  const facts: CouponFact[] = await odd(['A', 'B'])
  assert.deepEqual(facts.map((fact) => fact.state), ['not_found', 'unsupported'])
})

test('a failed catalogue read is not remembered, a good one is', async () => {
  for (const how of ['refused', 'thrown'] as const) {
    let reads = 0
    const catalogue = async () => {
      if (++reads > 1) return { ok: true as const, value: { maps: {}, termsByProductId: new Map() } as never }
      if (how === 'thrown') throw new Error('down')
      return { ok: false as const, code: 'unreachable' as const }
    }
    const rest: Partial<ReturnType<typeof seams>> = seams()
    delete rest.shop
    const deps = await liveQuoteDeps({ useDailyBudget: true }, { ...rest, catalogue })
    await deps.catalogue().then((answer) => assert.equal(answer.ok, false), () => assert.equal(how, 'thrown'))
    assert.equal((await deps.catalogue()).ok, true, how)
    await deps.catalogue()
    assert.equal(reads, 2, how)
  }
})
