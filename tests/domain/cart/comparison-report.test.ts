import assert from 'node:assert/strict'
import test from 'node:test'

import { readComparisonSummary, readShopSettingsCheck, type ShopSettingsSources } from '@/lib/domain/cart/comparison/report'

type Args = { where?: unknown; select?: Record<string, unknown>; take?: number }

test('the summary reads bounded rows without the trace and the amounts, and the last failure and first LIVE row as single rows', async () => {
  const calls: [string, Args][] = []
  const table = (name: string) => ({
    findMany: async (args: Args) => { calls.push([`${name}.findMany`, args]); return [] },
    findFirst: async (args: Args) => { calls.push([`${name}.findFirst`, args]); return null },
    findUnique: async () => null,
  })
  const client = { cartComparisonResult: table('result'), salesOrder: table('order'), salesOrderLine: table('line'), setting: table('setting') } as never
  const view = await readComparisonSummary(client, new Date('2026-12-28T15:00:00Z'))
  const rowReads = calls.filter(([name]) => name.startsWith('result.'))
  assert.equal(rowReads.filter(([name]) => name === 'result.findFirst').length, 3)
  for (const [, args] of rowReads) assert.ok(args.select && !('trace' in args.select) && !('parts' in args.select) && args.where, JSON.stringify(args))
  const window = rowReads.filter(([name]) => name === 'result.findMany')
  assert.equal(window.length, 1)
  assert.deepEqual(window[0]![1].where, { OR: [{ orderCreatedAt: { gte: new Date('2026-11-29T00:00:00Z') } }, { comparedAt: { gte: new Date('2026-11-29T00:00:00Z') } }] })
  assert.deepEqual([view.from, view.to, view.gate.ready, view.failing, view.matchRate.live], ['2026-11-29', '2026-12-28', false, [], { matched: 0, failed: 0 }])
})

const shopRow = (id: string, over: object = {}) => ({ zoneId: '1', zoneOrder: 0, locations: [{ type: 'country', code: 'GB' }], id, title: 'Free', enabled: true, requires: 'none', minAmount: null, ignoreDiscounts: false, ...over })
const method = { id: 'free_shipping:1', labels: { en: 'a', de: 'b', fr: 'c', es: 'd' }, courierKey: null, countries: ['GB'], requires: 'none' as const, minAmount: null, ignoreDiscounts: false }
const sources = (over: Partial<ShopSettingsSources> = {}): ShopSettingsSources => ({
  surcharges: async () => ({ EUR: '2', NOK: '2' }),
  markups: async () => ({ GBP: null, EUR: '2%', NOK: '3%', USD: '2%' }),
  rate: async () => '1.20000000',
  freeShippingSetting: async () => ({ ok: true, methods: [method] }),
  freeShippingRows: async () => ({ ok: true, value: [shopRow('free_shipping:1'), shopRow('free_shipping:2')] }),
  ...over,
})

test('the shop check gives the surcharge of each currency beside the markup of Aelia, and the free shipping methods that differ', async () => {
  const check = await readShopSettingsCheck(sources())
  assert.deepEqual(check.surcharges, { ok: true, rows: [
    { currency: 'EUR', setting: '2', aelia: '2%', differs: false },
    { currency: 'NOK', setting: '2', aelia: '3%', differs: true },
    { currency: 'USD', setting: null, aelia: '2%', differs: true },
  ] })
  assert.deepEqual(check.freeShipping, { ok: true, differences: [{ id: 'free_shipping:2', what: 'missing' }] })
})

test('a source that does not answer is "could not be read", never "no difference", and nothing of the shop\'s error gets out', async () => {
  const thrown = async (): Promise<never> => { throw new Error('https://shop.example.invalid ck_secret') }
  for (const over of [{ markups: thrown }, { surcharges: thrown }, { surcharges: async () => null }]) {
    const check = await readShopSettingsCheck(sources(over))
    assert.deepEqual([check.surcharges, check.freeShipping.ok], [{ ok: false }, true])
  }
  for (const over of [{ freeShippingRows: thrown }, { freeShippingRows: async () => ({ ok: false as const, reason: 'ck_secret' }) }, { freeShippingSetting: thrown }, { freeShippingSetting: async () => ({ ok: false as const }) }]) {
    const check = await readShopSettingsCheck(sources(over))
    assert.deepEqual([check.freeShipping, check.surcharges.ok], [{ ok: false }, true])
    assert.ok(!JSON.stringify(check).includes('ck_secret'))
  }
})

