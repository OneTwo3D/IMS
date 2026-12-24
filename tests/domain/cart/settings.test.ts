import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const rows = new Map<string, string>()
mock.module('@/lib/settings-store', {
  namedExports: { getSettingValue: async (key: string) => rows.get(key) ?? null },
})

async function settings() {
  return import('@/lib/domain/cart/settings')
}

test('engine is off when the row is absent', async () => {
  rows.clear()
  const { isCartEngineEnabled, isCartComparisonEnabled } = await settings()
  assert.equal(await isCartEngineEnabled(), false)
  assert.equal(await isCartComparisonEnabled(), false)
})

test('engine is on only for the exact string true', async () => {
  rows.clear()
  const { CART_ENGINE_SWITCH_KEY, isCartEngineEnabled } = await settings()
  for (const off of ['TRUE', '1', ' true', 'false', '']) {
    rows.set(CART_ENGINE_SWITCH_KEY, off)
    assert.equal(await isCartEngineEnabled(), false, JSON.stringify(off))
  }
  rows.set(CART_ENGINE_SWITCH_KEY, 'true')
  assert.equal(await isCartEngineEnabled(), true)
})

test('comparison is off while the engine is off, whatever its own row says', async () => {
  rows.clear()
  const { CART_ENGINE_SWITCH_KEY, CART_COMPARISON_SWITCH_KEY, isCartComparisonEnabled } = await settings()
  rows.set(CART_COMPARISON_SWITCH_KEY, 'true')
  assert.equal(await isCartComparisonEnabled(), false)
  rows.set(CART_ENGINE_SWITCH_KEY, 'false')
  assert.equal(await isCartComparisonEnabled(), false)
  rows.set(CART_ENGINE_SWITCH_KEY, 'true')
  assert.equal(await isCartComparisonEnabled(), true)
  rows.delete(CART_COMPARISON_SWITCH_KEY)
  assert.equal(await isCartComparisonEnabled(), false)
})

test('the registered switches carry the keys the readers read, default off and ADMIN', async () => {
  const { CART_ENGINE_SWITCH_KEY, CART_COMPARISON_SWITCH_KEY } = await settings()
  const { findSwitch } = await import('@/lib/domain/settings/system-switches')
  for (const key of [CART_ENGINE_SWITCH_KEY, CART_COMPARISON_SWITCH_KEY]) {
    const def = findSwitch(key)
    assert.equal(def?.defaultValue, 'false', key)
    assert.equal(def?.adminOnly, true, key)
  }
})

// --- The duty settings ---

test('the duty settings are read with their defaults, and handling is not known without its row', async () => {
  rows.clear()
  const { readDutyConfig } = await settings()
  assert.deepEqual(await readDutyConfig(), { ddpCountries: [], includeHandling: null, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' })
  rows.set('cart_duty_ddp_countries', ' ch, US ,')
  rows.set('cart_duty_transport_mode', 'freight')
  rows.set('cart_duty_preferential_rates', 'true')
  rows.set('cart_duty_include_handling', 'false')
  assert.deepEqual(await readDutyConfig(), { ddpCountries: ['CH', 'US'], includeHandling: false, transportMode: 'freight', preferentialRates: true, exportCountry: 'GB' })
  for (const [value, expected] of [['true', true], ['TRUE', null], ['1', null]] as const) {
    rows.set('cart_duty_include_handling', value)
    assert.equal((await readDutyConfig()).includeHandling, expected, value)
  }
  rows.set('cart_duty_preferential_rates', 'TRUE')
  assert.equal((await readDutyConfig()).preferentialRates, false)
})

test('a DDP country that is none, or a transport mode that is not known, is refused', async () => {
  const { readDutyConfig } = await settings()
  for (const [key, value] of [['cart_duty_ddp_countries', 'CH,UK'], ['cart_duty_ddp_countries', 'CH;US'], ['cart_duty_transport_mode', 'air'], ['cart_duty_transport_mode', 'Courier']] as const) {
    rows.clear()
    rows.set(key, value)
    await assert.rejects(readDutyConfig(), new RegExp(key), value)
  }
})
