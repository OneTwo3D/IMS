import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** What is read of the daily budget: the default only where there is no row. */
const stored = new Map<string, string>()
let unreadable = false
/** A key whose read fails; with `probe` the row itself can be read, so that only its value cannot be decrypted. */
let broken: { key: string; probe: boolean } | null = null
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValue: async (key: string) => {
      if (unreadable && key === 'product_translation_daily_budget_usd') throw new Error('cannot be read')
      if (broken?.key === key) throw new Error('cannot be read')
      return stored.get(key) ?? null
    },
  },
})
mock.module('@/lib/db', { namedExports: { db: { setting: { findUnique: async () => { if (broken && !broken.probe) throw new Error('the database is gone'); return null } } } } })
mock.module('@/lib/domain/product-master/settings', { namedExports: { PRODUCT_EDITOR_SWITCH_KEY: 'product_editor_enabled' } })

const budget = async () => {
  const { getTranslationConfig } = await import('@/lib/domain/product-master/translate/settings')
  const read = await getTranslationConfig()
  assert.ok(read.ok)
  return read.config.budgetUsd
}

test('the daily budget: 3 where nothing is stored, 0 where it says nothing', async () => {
  for (const [key, value] of [['api_key', 'k'], ['model', 'm'], ['input_usd_per_mtok', '1'], ['output_usd_per_mtok', '1']] as const) stored.set(`product_translation_${key}`, value)
  assert.equal(await budget(), '3')
  for (const [value, expected] of [['7.5', '7.5'], ['', '0'], ['  ', '0'], ['three', '0']] as const) {
    stored.set('product_translation_daily_budget_usd', value)
    assert.equal(await budget(), expected, value)
  }
})

test('a setting that cannot be read is said so, not taken for a budget of 0', async () => {
  const { getTranslationConfig } = await import('@/lib/domain/product-master/translate/settings')
  unreadable = true
  assert.deepEqual(await getTranslationConfig(), { ok: false, missing: ['product_translation_daily_budget_usd'], unreadable: true })
})

test('a failed read of the key, model or price is said so; a value that cannot be decrypted is a missing one', async () => {
  const { getTranslationConfig } = await import('@/lib/domain/product-master/translate/settings')
  unreadable = false
  for (const name of ['api_key', 'model', 'input_usd_per_mtok', 'output_usd_per_mtok']) {
    const key = `product_translation_${name}`
    broken = { key, probe: false }
    assert.deepEqual(await getTranslationConfig(), { ok: false, missing: [key], unreadable: true })
    broken = { key, probe: true }
    assert.deepEqual(await getTranslationConfig(), { ok: false, missing: [key] })
  }
  broken = null
})
