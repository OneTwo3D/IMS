import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/** THE DAY'S SPENDING AND THE TRANSLATION MEMORY against a real database (lib/domain/product-master/translate/). GATED on RUN_DB_RETENTION_TESTS. */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-translate-budget.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const budget = await import('@/lib/domain/product-master/translate/budget')
  const memory = await import('@/lib/domain/product-master/translate/memory')
  return { db, ...budget, ...memory }
}

const prices = { inputUsdPerMtok: '2', outputUsdPerMtok: '10' }

test('translation budget and memory', { skip }, async (t) => {
  const { db, costMicros, reserveSpend, settleSpend, releaseSpend, readMemory, writeMemory, memoryKey } = await setup()
  // Days nobody else uses.
  const day = (offset: number) => new Date(Date.UTC(2001, 0, 1 + offset + (process.pid % 300) * 20, 12))
  const days: string[] = []
  const row = (now: Date) => db.productTranslationSpend.findUnique({ where: { day: now.toISOString().slice(0, 10) } })
  const run = `translate-memory-${process.pid}-${Date.now()}`
  t.after(async () => {
    await db.productTranslationSpend.deleteMany({ where: { day: { in: days } } })
    await db.translationMemoryEntry.deleteMany({ where: { maskedTarget: { contains: run } } })
  })
  const fresh = async (offset: number) => {
    const now = day(offset)
    days.push(now.toISOString().slice(0, 10))
    await db.productTranslationSpend.deleteMany({ where: { day: days.at(-1)! } })
    return now
  }
  // 1000 in at $2 and 500 out at $10 per million: 7000 millionths.
  const call = { inputTokens: 1000, outputTokens: 500, prices }

  await t.test('cost in millionths, rounded up', () => {
    assert.equal(costMicros(1000, 500, prices), BigInt(7000))
    assert.equal(costMicros(1, 0, { inputUsdPerMtok: '0.0001', outputUsdPerMtok: '1' }), BigInt(1))
  })

  await t.test('reserved, settled with the real counts, or given back', async () => {
    const now = await fresh(1)
    const first = await reserveSpend({ ...call, now, budgetUsd: '1' })
    assert.ok(first.ok)
    assert.equal((await row(now))!.costMicros, BigInt(7000))
    await settleSpend(first.reservation, { inputTokens: 100, outputTokens: 20 }, prices)
    const settled = (await row(now))!
    assert.deepEqual([settled.calls, settled.inputTokens, settled.outputTokens, settled.costMicros], [1, BigInt(100), BigInt(20), BigInt(400)])
    const second = await reserveSpend({ ...call, now, budgetUsd: '1' })
    assert.ok(second.ok)
    await releaseSpend(second.reservation)
    assert.equal((await row(now))!.costMicros, BigInt(400))
  })

  await t.test('a budget of zero sends nothing, and a call dearer than the whole budget is too large', async () => {
    const now = await fresh(2)
    assert.deepEqual(await reserveSpend({ ...call, now, budgetUsd: '0' }), { ok: false, why: 'spent' })
    assert.deepEqual(await reserveSpend({ ...call, now, budgetUsd: '0.0069' }), { ok: false, why: 'too_large' })
    assert.equal(await row(now), null)
  })

  await t.test('eight reservations at once at the edge of the budget: exactly as many pass as fit (10 runs)', async () => {
    for (let index = 0; index < 10; index++) {
      const now = await fresh(3 + index)
      // Room for three calls of 7000 millionths and not a fourth.
      const results = await Promise.all(Array.from({ length: 8 }, () => reserveSpend({ ...call, now, budgetUsd: '0.0279' })))
      assert.equal(results.filter((result) => result.ok).length, 3, `run ${index}`)
      const after = (await row(now))!
      assert.deepEqual([after.costMicros, after.calls], [BigInt(21000), 3], `run ${index}`)
    }
  })

  await t.test('the memory answers the same masked text, per language and style version', async () => {
    const masked = `A ⟦1⟧ part ${run}`
    const segment = [{ masked, html: false }]
    await writeMemory('de', [{ masked, target: `Ein ⟦1⟧ Teil ${run}` }])
    assert.deepEqual([...(await readMemory('de', segment))], [[masked, `Ein ⟦1⟧ Teil ${run}`]])
    assert.equal((await readMemory('fr', segment)).size, 0)
    const { STYLE_VERSION } = await import('@/lib/domain/product-master/translate/glossary')
    const versions = STYLE_VERSION as { de: number }
    const before = memoryKey('de', masked)
    versions.de += 1
    try {
      assert.notEqual(memoryKey('de', masked), before)
      assert.equal((await readMemory('de', segment)).size, 0, 'a change of style is not answered from old texts')
    } finally {
      versions.de -= 1
    }
  })

  await t.test('a damaged entry is a miss, and two runs writing one entry do not fail', async () => {
    const masked = `The ⟦1⟧ one ${run}`
    await Promise.all(Array.from({ length: 6 }, () => writeMemory('de', [{ masked, target: `Das ⟦1⟧ Teil ${run}` }])))
    assert.equal(await db.translationMemoryEntry.count({ where: { maskedSourceSha256: memoryKey('de', masked) } }), 1)
    for (const damaged of [`Das Teil ${run}`, `Das ⟦1⟧ <b>Teil</b> ${run}`]) {
      await db.translationMemoryEntry.updateMany({ where: { maskedSourceSha256: memoryKey('de', masked) }, data: { maskedTarget: damaged } })
      assert.equal((await readMemory('de', [{ masked, html: true }])).size, 0, damaged)
    }
    await writeMemory('de', [{ masked, target: `Neu ⟦1⟧ ${run}` }])
    assert.equal((await readMemory('de', [{ masked, html: true }])).get(masked), `Neu ⟦1⟧ ${run}`)
  })
})

test('the translation settings are registered under the keys their reader uses, and the key is a secret that the command line stores', async () => {
  config({ path: '.env.local', quiet: true })
  const [{ SYSTEM_SWITCHES }, settings, { SENSITIVE_SETTING_KEYS }, { readFileSync }] = await Promise.all([
    import('@/lib/domain/settings/system-switches'), import('@/lib/domain/product-master/translate/settings'), import('@/lib/settings-store'), import('node:fs'),
  ])
  const byKey = new Map(SYSTEM_SWITCHES.map((setting) => [setting.key, setting]))
  for (const key of [settings.TRANSLATION_SWITCH_KEY, settings.TRANSLATION_MODEL_KEY, settings.TRANSLATION_INPUT_PRICE_KEY, settings.TRANSLATION_OUTPUT_PRICE_KEY, settings.TRANSLATION_BUDGET_KEY]) {
    assert.equal(byKey.get(key)?.adminOnly, true, key)
  }
  assert.equal(byKey.get(settings.TRANSLATION_BUDGET_KEY)!.defaultValue, settings.DEFAULT_DAILY_BUDGET_USD)
  assert.equal(byKey.get(settings.TRANSLATION_MODEL_KEY)!.defaultValue, '')
  assert.ok(SENSITIVE_SETTING_KEYS.has(settings.TRANSLATION_API_KEY_KEY))
  assert.equal(byKey.has(settings.TRANSLATION_API_KEY_KEY), false)
  assert.ok(readFileSync('scripts/cart-secret-cli.ts', 'utf8').includes(`'${settings.TRANSLATION_API_KEY_KEY}'`))
})
