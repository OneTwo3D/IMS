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
