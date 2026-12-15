import assert from 'node:assert/strict'
import test from 'node:test'

import { parseRepointArgs } from '../../lib/tax/storefront-mapping-repoint-cli.ts'
import {
  applyStorefrontMappingRepoint,
  parseRepointChoices,
  planStorefrontMappingRepoint,
  previewStorefrontMappingRepoint,
  type RepointMapping,
  type RepointRate,
} from '../../lib/tax/storefront-mapping-repoint.ts'

/**
 * The operator re-point: refuses inactive / replaced / other-Xero-type targets, writes only for the digest it printed, takes the locks in the census order, and logs one row per mapping.
 * Each arm has a `[mutation: ...]` line.
 */
const rate = (id: string, name: string, over: Partial<RepointRate> = {}): RepointRate => ({ id, name, active: true, replacedById: null, accountingTaxType: 'OUTPUT2', usedFor: 'BOTH', reverseCharge: false, ...over })
const RATES = [rate('old', 'UK Standard Rate (20%)', { active: false }), rate('uk', 'UK VAT'), rate('zero', 'Zero Rated (0%)', { accountingTaxType: 'ZERORATEDOUTPUT' }), rate('zold', 'Zero Rated VAT', { active: false, accountingTaxType: 'ZERORATEDOUTPUT' })]
const MAPS: RepointMapping[] = [{ externalTaxRateId: '112', externalName: 'UK VAT', taxRateId: 'old' }, { externalTaxRateId: '150', externalName: 'Zero Rated VAT', taxRateId: 'zold' }]
const refusals = (c: Array<[string, string]>, rates = RATES, maps = MAPS) => planStorefrontMappingRepoint(c.map(([a, b]) => ({ externalTaxRateId: a, targetTaxRateId: b })), maps, rates).rows.map((r) => r.refusal)

// [mutation: any one refusal arm removed -> that expectation fails]
test('the plan refuses every unsafe target and accepts the same-Xero-type active one', () => {
  assert.deepEqual(refusals([['112', 'uk'], ['150', 'zero']]), [null, null])
  assert.deepEqual(refusals([['112', 'old']]), ['TARGET_INACTIVE'], 'an inactive target (it is also the current rate) is refused before ALREADY_THERE')
  assert.deepEqual(refusals([['112', 'zero']]), ['NOT_A_DUPLICATE'])
  assert.deepEqual(refusals([['112', 'nope']]), ['TARGET_MISSING'])
  assert.deepEqual(refusals([['999', 'uk']]), ['NO_SUCH_MAPPING'])
  assert.deepEqual(refusals([['112', 'rep']], [...RATES, rate('rep', 'Rep', { replacedById: 'uk' })]), ['TARGET_REPLACED'])
  assert.deepEqual(refusals([['112', 'p']], [...RATES, rate('p', 'P', { usedFor: 'PURCHASE' })]), ['TARGET_NOT_FOR_SALES'])
  assert.deepEqual(refusals([['112', 'rc']], [...RATES, rate('rc', 'RC', { reverseCharge: true })]), ['TARGET_NOT_FOR_SALES'])
  assert.deepEqual(refusals([['112', 'uk'], ['112', 'uk']]), [null, 'DUPLICATE_CHOICE'])
  assert.deepEqual(refusals([['112', 'uk']], RATES, [{ externalTaxRateId: '112', externalName: 'x', taxRateId: 'uk' }]), ['ALREADY_THERE'])
  assert.deepEqual(refusals([['112', 'uk']], RATES.map((r) => (r.id === 'old' ? { ...r, accountingTaxType: null } : r))), ['NOT_A_DUPLICATE'], 'no code on the current rate: nothing proves the code stays')
})

test('the digest covers the choices and changes with any of them', () => {
  const a = planStorefrontMappingRepoint([{ externalTaxRateId: '112', targetTaxRateId: 'uk' }], MAPS, RATES).digest
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.notEqual(a, planStorefrontMappingRepoint([{ externalTaxRateId: '150', targetTaxRateId: 'zero' }], MAPS, RATES).digest)
  assert.equal(a, planStorefrontMappingRepoint([{ externalTaxRateId: '112', targetTaxRateId: 'uk' }], MAPS, RATES).digest)
})

test('choices and arguments parse strictly; --apply and --confirm go together; dry run is the default', () => {
  assert.deepEqual(parseRepointChoices(['112=abc']), [{ externalTaxRateId: '112', targetTaxRateId: 'abc' }])
  assert.equal(parseRepointChoices(['112']), null)
  assert.equal(parseRepointChoices(['112=a=b']), null)
  const dry = parseRepointArgs(['--map', '112=abc'])
  assert.ok(!('code' in dry) && dry.apply === false)
  assert.deepEqual(parseRepointArgs(['--map', '112=abc', '--apply']), { code: 'BAD_ARGUMENTS' })
  assert.deepEqual(parseRepointArgs(['--map', '112=abc', '--confirm', 'x'.repeat(64)]), { code: 'BAD_ARGUMENTS' })
  assert.deepEqual(parseRepointArgs([]), { code: 'BAD_ARGUMENTS' })
  assert.deepEqual(parseRepointArgs(['--map', '112=abc', '--apply', '--confirm', 'a'.repeat(64)]).constructor, Object)
})

/** A transaction double that records every statement in order. */
function fakeDb(maps = MAPS, rates = RATES) {
  const log: string[] = []
  const rows: Array<Record<string, unknown>> = []
  const state = maps.map((m) => ({ ...m }))
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => { log.push(`exec:${strings.join('?').includes('advisory_xact_lock_shared') ? 'mapping-lock' : 'tax-code-lock'}`); return 0 },
    $queryRaw: async (first: TemplateStringsArray | { sql?: string; strings?: string[] }, ...values: unknown[]) => {
      const text = Array.isArray(first) ? (first as unknown as string[]).join('?') : String((first as { sql?: string }).sql ?? (first as { strings?: string[] }).strings?.join('?') ?? '')
      if (/FROM tax_rates/.test(text)) { log.push('lock-rates'); return [] }
      if (/FROM shopping_tax_rate_mappings/.test(text)) { log.push('lock-mappings'); return [] }
      if (/UPDATE/.test(text)) {
        const sqlValues = (first as unknown as { values?: unknown[] }).values ?? values
        const [taxRateId, , , woo] = sqlValues as string[]
        const target = state.find((s) => s.externalTaxRateId === woo)
        if (!target) return []
        log.push(`repoint:${woo}->${taxRateId}`)
        target.taxRateId = taxRateId!
        return [{ id: woo }]
      }
      return []
    },
    shoppingTaxRateMapping: { findMany: async () => state.map((s) => ({ ...s })) },
    taxRate: { findMany: async () => rates, findUnique: async ({ where }: { where: { id: string } }) => rates.find((r) => r.id === where.id) ?? null },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { log.push(`activity:${String(data.action)}`); rows.push(data); return {} } },
  }
  const db = { ...tx, $transaction: async <T>(fn: (t: never) => Promise<T>) => fn(tx as never) }
  return { db, log, rows, state }
}

test('preview writes nothing', async () => {
  const f = fakeDb()
  const plan = await previewStorefrontMappingRepoint(f.db as never, [{ externalTaxRateId: '112', targetTaxRateId: 'uk' }])
  assert.equal(plan.applicable, 1)
  assert.deepEqual(f.log, [])
})

// [mutation: the digest compare removed -> the mismatch arm writes; mutation: the refusal check removed -> the refused arm writes]
test('apply with the printed digest writes every row and one ActivityLog row per mapping; the locks come first, in the census order', async () => {
  const f = fakeDb()
  const choices = [{ externalTaxRateId: '112', targetTaxRateId: 'uk' }, { externalTaxRateId: '150', targetTaxRateId: 'zero' }]
  const plan = await previewStorefrontMappingRepoint(f.db as never, choices)
  const done = await applyStorefrontMappingRepoint(f.db as never, choices, plan.digest, { osUser: 'ops', host: 'h' })
  assert.equal(done.outcome, 'APPLIED')
  assert.deepEqual((f.rows[0]!.metadata as { operator: unknown }).operator, { osUser: 'ops', host: 'h' }, 'the OS user is recorded')
  assert.deepEqual(f.state.map((s) => s.taxRateId), ['uk', 'zero'])
  assert.equal(f.rows.length, 2)
  assert.ok(f.rows.every((r) => r.action === 'storefront_tax_mapping_repointed' && r.entityType === 'SETTING'))
  assert.deepEqual(f.log.slice(0, 2), ['exec:tax-code-lock', 'exec:mapping-lock'])
  assert.deepEqual(f.log.slice(2, 4), ['lock-rates', 'lock-mappings'], 'ALL target rows in one statement, then the chosen mapping rows FOR UPDATE, before any write')
  assert.equal(f.log.filter((l) => l === 'lock-rates').length, 1)
  assert.ok(f.log.findIndex((l) => l.startsWith('repoint:')) > 3)
  assert.equal(f.log.filter((l) => l.startsWith('repoint:')).length, 2)
})

test('a wrong digest, a refused choice and an empty choice list write nothing', async () => {
  for (const [choices, digest, code] of [
    [[{ externalTaxRateId: '112', targetTaxRateId: 'uk' }], 'f'.repeat(64), 'DIGEST_MISMATCH'],
    [[{ externalTaxRateId: '112', targetTaxRateId: 'old' }], 'f'.repeat(64), 'PLAN_HAS_REFUSALS'],
    [[{ externalTaxRateId: '112', targetTaxRateId: 'uk' }, { externalTaxRateId: '150', targetTaxRateId: 'uk' }], 'f'.repeat(64), 'PLAN_HAS_REFUSALS'],
    [[], 'f'.repeat(64), 'NOTHING_CHOSEN'],
  ] as const) {
    const f = fakeDb()
    const result = await applyStorefrontMappingRepoint(f.db as never, [...choices], digest)
    assert.equal(result.outcome, 'REFUSED')
    if (result.outcome === 'REFUSED') assert.equal(result.code, code)
    assert.deepEqual(f.state.map((s) => s.taxRateId), ['old', 'zold'])
    assert.equal(f.rows.length, 0)
    assert.equal(f.log.filter((l) => l.startsWith('repoint:')).length, 0)
  }
})

test('a target that goes inactive between the preview and the apply is refused at the apply (it is re-read under the lock)', async () => {
  const rates = RATES.map((r) => ({ ...r }))
  const f = fakeDb(MAPS, rates)
  const choices = [{ externalTaxRateId: '112', targetTaxRateId: 'uk' }]
  const plan = await previewStorefrontMappingRepoint(f.db as never, choices)
  rates.find((r) => r.id === 'uk')!.active = false
  const result = await applyStorefrontMappingRepoint(f.db as never, choices, plan.digest)
  assert.equal(result.outcome, 'REFUSED')
  assert.equal(f.rows.length, 0)
})

test('a true duplicate is required: percentage, country, reporting category, scheme posting type and compound flag each refuse, naming the field', () => {
  const base = { rate: '0.2000', countryCode: 'GB', reportingCategory: 'DOMESTIC', schemePostingTaxType: null, isCompound: false }
  const rates = [rate('old', 'Old', { ...base, active: false }), rate('a', 'A', base), rate('pct', 'P', { ...base, rate: '0.0500' }), rate('c', 'C', { ...base, countryCode: 'IE' }), rate('r', 'R', { ...base, reportingCategory: 'EC_SALES' }), rate('s', 'S', { ...base, schemePostingTaxType: 'TAX131' }), rate('k', 'K', { ...base, isCompound: true }), rate('g', 'G', { ...base, countryCode: 'uk' })]
  const maps = [{ externalTaxRateId: '1', externalName: 'x', taxRateId: 'old' }]
  const plan = (t: string) => planStorefrontMappingRepoint([{ externalTaxRateId: '1', targetTaxRateId: t }], maps, rates).rows[0]!
  assert.equal(plan('a').refusal, null)
  assert.equal(plan('g').refusal, null, 'UK is GB')
  for (const [t, field] of [['pct', 'percentage'], ['c', 'country'], ['r', 'reporting category'], ['s', 'scheme posting type'], ['k', 'compound flag']] as const) {
    assert.equal(plan(t).refusal, 'NOT_A_DUPLICATE', t)
    assert.equal(plan(t).differs, field, t)
  }
})

test('a mapping to a replaced rate may be re-pointed at its own replacement (compared at the END of the chain, whose code is the live one)', () => {
  const rates = [rate('old', 'Old', { active: false, replacedById: 'new', accountingTaxType: 'TAX005' }), rate('new', 'New', { accountingTaxType: 'TAX031' }), rate('other', 'Other', { accountingTaxType: 'TAX099' })]
  const maps = [{ externalTaxRateId: '1', externalName: 'x', taxRateId: 'old' }]
  const plan = (t: string) => planStorefrontMappingRepoint([{ externalTaxRateId: '1', targetTaxRateId: t }], maps, rates).rows[0]!
  assert.equal(plan('new').refusal, null)
  assert.equal(plan('other').refusal, 'NOT_A_DUPLICATE')
})

test('DROP: an unadopted mapping can be dropped with a digest and one log row; an adopted one and an unknown one are refused', async () => {
  const maps = [{ externalTaxRateId: '112', externalName: 'a', taxRateId: 'old', storeIdentity: null }, { externalTaxRateId: '150', externalName: 'b', taxRateId: 'zold', storeIdentity: 'https://s' }]
  const refused = planStorefrontMappingRepoint([{ externalTaxRateId: '150', targetTaxRateId: null }, { externalTaxRateId: '999', targetTaxRateId: null }], maps, RATES)
  assert.deepEqual(refused.rows.map((r) => r.refusal), ['DROP_ADOPTED', 'NO_SUCH_MAPPING'])
  assert.deepEqual(parseRepointChoices(['drop:112']), [{ externalTaxRateId: '112', targetTaxRateId: null }])
  const f = fakeDb(maps as never)
  const deleted: string[] = []
  ;(f.db.shoppingTaxRateMapping as unknown as { delete: (a: { where: { connector_externalTaxRateId: { externalTaxRateId: string } } }) => Promise<unknown> }).delete = async (a) => { deleted.push(a.where.connector_externalTaxRateId.externalTaxRateId); return {} }
  const choices = [{ externalTaxRateId: '112', targetTaxRateId: null }]
  const plan = await previewStorefrontMappingRepoint(f.db as never, choices)
  assert.equal((await applyStorefrontMappingRepoint(f.db as never, choices, 'f'.repeat(64))).outcome, 'REFUSED')
  assert.deepEqual(deleted, [])
  assert.equal((await applyStorefrontMappingRepoint(f.db as never, choices, plan.digest)).outcome, 'APPLIED')
  assert.deepEqual(deleted, ['112'])
  assert.deepEqual(f.rows.map((r) => r.action), ['storefront_tax_mapping_dropped'])
})

// [mutation: the FOR UPDATE row lock removed -> the lock-mappings expectation fails; the digest holds each row's CURRENT rate, so a row another writer moved after the preview refuses]
test('a mapping another writer re-pointed after the preview makes the digest stale: nothing is written', async () => {
  const f = fakeDb()
  const choices = [{ externalTaxRateId: '112', targetTaxRateId: 'uk' }]
  const plan = await previewStorefrontMappingRepoint(f.db as never, choices)
  f.state[0]!.taxRateId = 'zero'
  const result = await applyStorefrontMappingRepoint(f.db as never, choices, plan.digest)
  assert.equal(result.outcome, 'REFUSED')
  assert.equal(f.rows.length, 0)
})
