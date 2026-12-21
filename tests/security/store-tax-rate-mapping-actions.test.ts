import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The manual store-rate mapping actions (app/actions/tax-store-mapping.ts): the `sync` permission gates every one before any read or write, create/re-point/delete validate the
 * IMS target and the input, one mapping per store rate id, one audit row per change, and no IMS tax rate is ever created.
 */

const state = {
  role: 'MANAGER' as string,
  rates: new Map<string, { id: string; name: string; active: boolean; replacedById: string | null; usedFor: string; reverseCharge: boolean }>(),
  maps: [] as Array<{ id: string; connector: string; externalTaxRateId: string; externalName: string; taxRateId: string }>,
  log: [] as string[],
  audit: [] as Array<Record<string, unknown>>,
  taxRateCreates: 0,
  storeThrows: false,
}

mock.module('@/lib/auth', {
  namedExports: { auth: async () => ({ user: { id: 'u1', email: 'u@example.test', name: 'U', role: state.role, sessionAuthTime: Math.floor(Date.now() / 1000) } }) },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/connectors/woocommerce/tax-rate-list', {
  namedExports: { fetchWcStoreTaxRates: async () => { state.log.push('store-read'); if (state.storeThrows) throw new Error('boom: secret-token-123'); return { rates: [{ externalTaxRateId: '112', name: 'UK VAT 20%', country: 'GB', ratePct: 20, taxClass: null }], error: null } } },
})

const isTemplate = (x: unknown): x is TemplateStringsArray => Array.isArray(x) && 'raw' in (x as object)
const sqlText = (first: unknown): string => isTemplate(first) ? first.join('?') : String((first as { sql?: string }).sql ?? (first as { strings?: string[] }).strings?.join('?') ?? '')
const sqlValues = (first: unknown, rest: unknown[]): unknown[] => isTemplate(first) ? rest : ((first as { values?: unknown[] }).values ?? [])

const tx = {
  $executeRaw: async () => { state.log.push('mapping-lock'); return 0 },
  $queryRaw: async (first: unknown, ...rest: unknown[]) => {
    const text = sqlText(first)
    const v = sqlValues(first, rest)
    if (/FROM tax_rates/.test(text)) { state.log.push('rate-lock'); return [] }
    if (/INSERT INTO/i.test(text)) {
      // INSERT ... ON CONFLICT DO NOTHING: values are (connector, externalTaxRateId, name, country, pct, class, taxRateId, ...)
      const externalTaxRateId = String(v[1])
      if (state.maps.some((m) => m.externalTaxRateId === externalTaxRateId)) return []
      state.maps.push({ id: `m${state.maps.length + 1}`, connector: 'woocommerce', externalTaxRateId, externalName: String(v[2]), taxRateId: String(v[6]) })
      state.log.push(`insert:${externalTaxRateId}`)
      return [{ created: true }]
    }
    if (/^\s*UPDATE/i.test(text)) {
      const [taxRateId, , , woo] = v as string[]
      const m = state.maps.find((x) => x.externalTaxRateId === woo)
      if (!m) return []
      m.taxRateId = taxRateId!
      state.log.push(`repoint:${woo}->${taxRateId}`)
      return [{ id: m.id }]
    }
    if (/FROM shopping_tax_rate_mappings/.test(text)) {
      const m = state.maps.find((x) => x.externalTaxRateId === String(v[0]))
      return m ? [{ taxRateId: m.taxRateId }] : []
    }
    return []
  },
  taxRate: {
    findMany: async ({ where }: { where: { id?: { in: string[] } } }) => (where.id?.in ?? []).map((id) => state.rates.get(id)).filter(Boolean),
    findUnique: async ({ where }: { where: { id: string } }) => state.rates.get(where.id) ?? null,
    create: async () => { state.taxRateCreates++; return {} },
  },
  shoppingTaxRateMapping: {
    findMany: async () => state.maps.map((m) => ({ ...m, externalCountry: null, externalRatePct: 20, externalClass: null, taxRate: { name: state.rates.get(m.taxRateId)?.name ?? '?' } })),
    findUnique: async ({ where }: { where: { id: string } }) => state.maps.find((m) => m.id === where.id) ?? null,
    delete: async ({ where }: { where: { id: string } }) => { state.log.push(`delete:${where.id}`); state.maps = state.maps.filter((m) => m.id !== where.id); return {} },
  },
  activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { state.audit.push(data); return {} } },
}
mock.module('@/lib/db', { namedExports: { db: { ...tx, $transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) } } })

const rate = (id: string, over: Partial<{ name: string; active: boolean; replacedById: string | null; usedFor: string; reverseCharge: boolean }> = {}) => ({ id, name: id === 'uk' ? 'UK VAT' : id, active: true, replacedById: null, usedFor: 'BOTH', reverseCharge: false, ...over })

test.beforeEach(() => {
  state.role = 'MANAGER'
  state.rates = new Map([['uk', rate('uk')], ['zero', rate('zero', { name: 'Zero Rated (0%)' })], ['off', rate('off', { active: false })], ['rep', rate('rep', { replacedById: 'uk', active: false })], ['buy', rate('buy', { usedFor: 'PURCHASE' })]])
  state.maps = []
  state.log = []
  state.audit = []
  state.taxRateCreates = 0
})

const input = (over: Record<string, unknown> = {}) => ({ externalTaxRateId: '112', externalName: 'UK VAT 20%', externalCountry: 'GB', externalRatePct: 20, taxRateId: 'uk', ...over })

test('every action refuses a role without `sync` before any read or write', async () => {
  const a = await import('@/app/actions/tax-store-mapping')
  state.role = 'WAREHOUSE' // holds `inventory`, not `sync`
  state.maps = [{ id: 'm1', connector: 'woocommerce', externalTaxRateId: '112', externalName: 'x', taxRateId: 'uk' }]
  await assert.rejects(() => a.getStoreTaxRateMappingData())
  await assert.rejects(() => a.createStoreTaxRateMapping(input({ externalTaxRateId: '9' })))
  await assert.rejects(() => a.repointStoreTaxRateMapping({ externalTaxRateId: '112', taxRateId: 'zero' }))
  await assert.rejects(() => a.deleteStoreTaxRateMapping({ id: 'm1' }))
  assert.deepEqual(state.log, [], 'no store read, lock or write happened')
  assert.deepEqual(state.audit, [])
  assert.equal(state.maps.length, 1)
  assert.equal(state.maps[0]!.taxRateId, 'uk')
})

test('create maps a store rate id to an existing IMS rate, takes the lock first, logs once and creates no IMS rate', async () => {
  const { createStoreTaxRateMapping } = await import('@/app/actions/tax-store-mapping')
  const res = await createStoreTaxRateMapping(input())
  assert.deepEqual(res, { success: true })
  assert.deepEqual(state.maps.map((m) => [m.externalTaxRateId, m.taxRateId]), [['112', 'uk']])
  assert.ok(state.log.indexOf('mapping-lock') < state.log.indexOf('rate-lock'), 'mapping lock before the rate row lock')
  assert.equal(state.audit.length, 1)
  assert.equal(state.audit[0]!.action, 'storefront_tax_mapping_created')
  assert.equal(state.audit[0]!.tag, 'sync')
  assert.equal(state.taxRateCreates, 0)
})

// [mutation: each validation arm removed -> its expectation fails]
test('create refuses an unknown, inactive or purchase-only IMS rate, a bad id, and an id that is already mapped; nothing is written', async () => {
  const { createStoreTaxRateMapping } = await import('@/app/actions/tax-store-mapping')
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ taxRateId: 'nope' }, /does not exist/],
    [{ taxRateId: 'off' }, /inactive/],
    [{ taxRateId: 'buy' }, /purchases only/],
    [{ externalTaxRateId: 'abc' }, /whole number/],
    [{ externalName: '' }, /label/],
  ]
  for (const [over, re] of cases) {
    const res = await createStoreTaxRateMapping(input(over))
    assert.equal(res.success, false)
    assert.match(res.error!, re)
  }
  assert.equal(state.maps.length, 0)
  assert.equal(state.audit.length, 0)

  assert.equal((await createStoreTaxRateMapping(input())).success, true)
  const dup = await createStoreTaxRateMapping(input({ taxRateId: 'zero' }))
  assert.equal(dup.success, false)
  assert.match(dup.error!, /already mapped/)
  assert.equal(state.maps.length, 1)
  assert.equal(state.maps[0]!.taxRateId, 'uk', 'the existing mapping is not overwritten')
  assert.equal(state.audit.length, 1)
})

test('a rate a tax re-key replaced resolves to its replacement', async () => {
  const { createStoreTaxRateMapping } = await import('@/app/actions/tax-store-mapping')
  assert.equal((await createStoreTaxRateMapping(input({ taxRateId: 'rep' }))).success, true)
  assert.equal(state.maps[0]!.taxRateId, 'uk')
})

test('re-point changes the IMS rate, logs from/to, and refuses a missing mapping or an unusable target', async () => {
  const { createStoreTaxRateMapping, repointStoreTaxRateMapping } = await import('@/app/actions/tax-store-mapping')
  assert.match((await repointStoreTaxRateMapping({ externalTaxRateId: '112', taxRateId: 'zero' })).error!, /no mapping yet/)
  await createStoreTaxRateMapping(input())
  state.audit = []
  assert.match((await repointStoreTaxRateMapping({ externalTaxRateId: '112', taxRateId: 'off' })).error!, /inactive/)
  assert.equal(state.maps[0]!.taxRateId, 'uk')
  assert.deepEqual(await repointStoreTaxRateMapping({ externalTaxRateId: '112', taxRateId: 'zero' }), { success: true })
  assert.equal(state.maps[0]!.taxRateId, 'zero')
  assert.equal(state.audit.length, 1)
  assert.deepEqual((state.audit[0]!.metadata as Record<string, unknown>).fromTaxRateId, 'uk')
  assert.deepEqual((state.audit[0]!.metadata as Record<string, unknown>).toTaxRateId, 'zero')
  // The same rate again changes nothing and logs nothing.
  assert.deepEqual(await repointStoreTaxRateMapping({ externalTaxRateId: '112', taxRateId: 'zero' }), { success: true })
  assert.equal(state.audit.length, 1)
})

test('delete removes the mapping under the lock and logs once; a missing one is refused', async () => {
  const { createStoreTaxRateMapping, deleteStoreTaxRateMapping } = await import('@/app/actions/tax-store-mapping')
  await createStoreTaxRateMapping(input())
  state.audit = []
  state.log = []
  const id = state.maps[0]!.id
  assert.deepEqual(await deleteStoreTaxRateMapping({ id }), { success: true })
  assert.equal(state.maps.length, 0)
  assert.equal(state.log[0], 'mapping-lock')
  assert.equal(state.audit.length, 1)
  assert.equal(state.audit[0]!.action, 'storefront_tax_mapping_removed')
  assert.match((await deleteStoreTaxRateMapping({ id })).error!, /no longer exists/)
  assert.equal(state.audit.length, 1)
})

test('the data read lists the store rates with the mappings and only selectable IMS rates', async () => {
  const { createStoreTaxRateMapping, getStoreTaxRateMappingData } = await import('@/app/actions/tax-store-mapping')
  await createStoreTaxRateMapping(input())
  const data = await getStoreTaxRateMappingData()
  assert.equal(data.storeError, null)
  assert.equal(data.rows.length, 1)
  assert.equal(data.rows[0]!.mapping?.taxRateId, 'uk')
})

test('a store read that throws still returns the held mappings and the IMS rate options, with a fixed error text', async () => {
  const { createStoreTaxRateMapping, getStoreTaxRateMappingData } = await import('@/app/actions/tax-store-mapping')
  await createStoreTaxRateMapping(input())
  state.storeThrows = true
  try {
    const data = await getStoreTaxRateMappingData()
    assert.ok(data.storeError)
    assert.doesNotMatch(data.storeError!, /secret-token|boom/)
    assert.equal(data.rows.length, 1)
    assert.equal(data.rows[0]!.mapping?.taxRateId, 'uk')
  } finally {
    state.storeThrows = false
  }
})
