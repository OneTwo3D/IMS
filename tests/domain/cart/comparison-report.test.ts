import assert from 'node:assert/strict'
import test from 'node:test'

import { ENGINE_VERSION } from '@/lib/domain/cart/quote/types'
import { connectedShopSettingsSources, readComparisonOrder, readComparisonSummary, readShopSettingsCheck, type ShopSettingsSources } from '@/lib/domain/cart/comparison/report'

type Args = { where?: unknown; select?: Record<string, unknown>; take?: number }

test('the summary reads bounded rows without the trace and the amounts, and the last failure and first LIVE row as single rows', async () => {
  const calls: [string, Args][] = []
  const table = (name: string) => ({
    findMany: async (args: Args) => { calls.push([`${name}.findMany`, args]); return [] },
    findFirst: async (args: Args) => { calls.push([`${name}.findFirst`, args]); return null },
    findUnique: async () => null,
  })
  const client = { cartComparisonResult: table('result'), salesOrder: { ...table('order'), count: async () => 0 }, salesOrderLine: table('line'), setting: table('setting') } as never
  const view = await readComparisonSummary(client, new Date('2026-12-28T15:00:00Z'))
  const rowReads = calls.filter(([name]) => name.startsWith('result.'))
  assert.equal(rowReads.filter(([name]) => name === 'result.findFirst').length, 5)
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
    { currency: 'EUR', setting: '2', aelia: '2%', state: 'same' },
    { currency: 'NOK', setting: '2', aelia: '3%', state: 'differs' },
    { currency: 'USD', setting: null, aelia: '2%', state: 'differs' },
  ] })
  assert.deepEqual(check.freeShipping, { ok: true, differences: [{ id: 'free_shipping:2', what: 'missing' }], notChecked: [] })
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


const NOW = new Date('2026-12-28T15:00:00Z')
let n = 0
const stored = (over: Record<string, unknown> = {}) => ({
  salesOrderId: `so-${++n}`, kind: 'LIVE', status: 'MATCH', cause: null, skipReason: null, region: 'GB', tradeAccount: false, currency: 'GBP',
  surchargeDiffers: false, surchargePercent: null, fxRateDiffers: false, orderCreatedAt: new Date('2026-12-27T10:00:00Z'), comparedAt: new Date('2026-12-27T11:00:00Z'), ...over,
})
function holding(rows: ReturnType<typeof stored>[], log: string[] = []) {
  const note = <T>(name: string, answer: T) => async () => { log.push(name); return answer }
  return {
    cartComparisonResult: { findMany: note('result.findMany', rows), findFirst: note('result.findFirst', null) },
    salesOrder: { findMany: note('order.findMany', []), count: note('order.count', 0) },
    salesOrderLine: { findMany: note('line.findMany', []) },
    setting: { findUnique: note('setting.findUnique', { value: '2026-12-01T00:00:00Z' }) },
  } as never
}

test('the orders still to be compared are read before the rows', async () => {
  const log: string[] = []
  await readComparisonSummary(holding([], log), NOW)
  assert.ok(log.indexOf('order.findMany') >= 0 && log.indexOf('order.findMany') < log.indexOf('result.findMany'), log.join(' '))
})

test('orders that were not compared are counted by kind and reason, eBay apart', async () => {
  const skipped = (skipReason: string, over: object = {}) => stored({ status: 'SKIPPED', region: null, skipReason, ...over })
  const view = await readComparisonSummary(holding([
    stored(), stored({ status: 'FAIL' }), stored({ tradeAccount: true }), skipped('unmapped_product'), skipped('unmapped_product'), skipped('cancelled'), skipped('other_channel'),
    stored({ kind: 'REPLAY' }), skipped('legacy_duty', { kind: 'REPLAY' }),
  ]), NOW)
  assert.deepEqual(view.notCompared, {
    live: { skipped: 3, total: 6, ebay: 1, reasons: [{ reason: 'unmapped_product', count: 2 }, { reason: 'cancelled', count: 1 }] },
    replay: { skipped: 1, total: 2, ebay: 0, reasons: [{ reason: 'legacy_duty', count: 1 }] },
  })
})

test('a failure of an unknown cause or none counts as failing, and a status the code does not know matches nothing', async () => {
  const view = await readComparisonSummary(holding([
    stored({ status: 'FAIL', cause: 'brand_new' }), stored({ status: 'FAIL' }), stored({ status: 'PASS_INPUT_CHANGED', cause: 'price_changed' }),
    stored({ status: 'ODD' }), stored({ kind: 'ODD' }),
  ]), NOW)
  assert.deepEqual(view.causes.map((cause) => [cause.cause, cause.failing]), [['brand_new', true], ['not_known', true], ['price_changed', false]])
  assert.deepEqual(view.matchRate, { live: { matched: 1, failed: 2 }, replay: { matched: 0, failed: 0 } })
  assert.deepEqual([view.unreadableTotal, view.unreadable.map((row) => row.kind).sort()], [2, ['LIVE', 'ODD']])
})

test('an empty markup answer is "could not be read"', async () => {
  const check = await readShopSettingsCheck(sources({ markups: async () => ({}) }))
  assert.deepEqual(check.surcharges, { ok: false })
})

// --- Leftovers of the report review ---

test('a surcharge the shop does not list, or a plain markup without a rate, is never "same" or "differs"', async () => {
  const check = await readShopSettingsCheck(sources({
    surcharges: async () => ({ SEK: '0', USD: '2', EUR: '2' }),
    markups: async () => ({ GBP: null, USD: '0.02', EUR: null }),
    rate: async () => null,
  }))
  assert.deepEqual(check.surcharges.ok && check.surcharges.rows.map((row) => [row.currency, row.state]), [['EUR', 'differs'], ['SEK', 'not_in_shop'], ['USD', 'no_rate']])
})

test('no currency but GBP on either side gives no row', async () => {
  const check = await readShopSettingsCheck(sources({ surcharges: async () => ({}), markups: async () => ({ GBP: null }) }))
  assert.deepEqual(check.surcharges, { ok: true, rows: [] })
})

test('an enabled method of the rest-of-world zone is named as not checked', async () => {
  const check = await readShopSettingsCheck(sources({
    freeShippingRows: async () => ({ ok: true, value: [shopRow('free_shipping:1'), shopRow('free_shipping:9', { zoneId: '0' }), shopRow('free_shipping:8', { zoneId: '0', enabled: false })] }),
  }))
  assert.deepEqual(check.freeShipping, { ok: true, differences: [], notChecked: ['free_shipping:9'] })
})

test('the shop check does not read markups where an entry names no currency', async () => {
  const answer = { ok: true, base: 'GBP', last_update: '2026-12-27T00:00:00Z', rates: [{ currency: 'EUR', rate: '1.2', markup: '2%' }, { currency: '', rate: '1', markup: '2%' }] }
  const client = { setting: { findUnique: async () => null } } as never
  const read = { settings: { url: 'https://shop.example.invalid', secret: 's' }, fetchImpl: (async () => new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })) as never }
  await assert.rejects(connectedShopSettingsSources(client, NOW, { read, now: NOW }).markups(), /woo_markups_/)
})

test('the surcharge used and its state come from one row, a currency without a percentage stays, and the markup is beside it', async () => {
  const nok = (over: object) => stored({ currency: 'NOK', surchargePercent: '2.00', shopMarkup: '2%', ...over })
  const view = await readComparisonSummary(holding([
    nok({}), nok({ surchargePercent: '3.00', surchargeDiffers: true, shopMarkup: '2.5%' }), stored({ currency: 'EUR', surchargeDiffers: true, shopMarkup: '2%' }),
  ]), NOW)
  assert.deepEqual(view.surchargeUsed, [
    { currency: 'EUR', percent: null, markup: '2%', differs: true },
    { currency: 'NOK', percent: '3', markup: '2.5%', differs: true },
  ])
})

test('the products of the fixed-price orders are read for all of them', async () => {
  let asked: string[] = []
  const client = holding(Array.from({ length: 201 }, () => stored({ cause: 'fixed_currency_price', status: 'PASS_INPUT_CHANGED' }))) as unknown as Record<string, unknown>
  client.product = { findMany: async (args: { where: { salesOrderLines: { some: { orderId: { in: string[] } } } } }) => { asked = args.where.salesOrderLines.some.orderId.in; return [{ sku: 'B', name: 'Bolt' }, { sku: 'A', name: 'washer' }, { sku: 'C', name: 'bolt' }] } }
  const view = await readComparisonSummary(client as never, NOW)
  assert.equal(asked.length, 201)
  // By name in any letter case, then by SKU, as every staff list of products.
  assert.deepEqual(view.fixedPriceProducts, [{ sku: 'B', name: 'Bolt' }, { sku: 'C', name: 'bolt' }, { sku: 'A', name: 'washer' }])
})

test('the summary says how many days it takes, whether the comparison is on and when it last compared a new order', async () => {
  const client = holding([]) as unknown as { cartComparisonResult: { findFirst: unknown }; setting: { findUnique: unknown } }
  client.cartComparisonResult.findFirst = async (args: { orderBy: { comparedAt?: string }; where: { kind?: string; status?: string } }) =>
    (args.orderBy.comparedAt === 'desc' && String((args.where.status as unknown as { in?: string[] })?.in) === 'MATCH,PASS_INPUT_CHANGED,FAIL' && args.where.kind === 'LIVE' ? { comparedAt: new Date('2026-10-02T23:30:00Z') } : null)
  client.setting.findUnique = async ({ where }: { where: { key: string } }) => (where.key === 'cart_comparison_enabled' ? { value: 'true' } : null)
  const on = await readComparisonSummary(client as never, NOW)
  assert.deepEqual([on.days, on.comparisonOn, on.latestComparison], [30, true, '2026-10-03'])
  const off = await readComparisonSummary(holding([]), NOW)
  assert.deepEqual([off.comparisonOn, off.latestComparison], [false, null])
})

test('unreadable rows are left out of the match rate, and a cause is failing where any of its rows failed', async () => {
  const view = await readComparisonSummary(holding([
    stored({ status: 'PASS_INPUT_CHANGED', cause: 'rounding' }), stored({ status: 'FAIL', cause: 'rounding' }), stored({ status: 'FAIL', region: null }),
  ]), NOW)
  assert.deepEqual(view.matchRate.live, { matched: 1, failed: 1 })
  assert.deepEqual(view.causes.map((cause) => [cause.cause, cause.failing]), [['rounding', true]])
})

test('amounts that are no list, or none on a compared order, are said to be unreadable', async () => {
  const of = async (over: object) => {
    const row = { ...stored(), parts: [{ part: 'total' }], marks: [], trace: null, engineVersion: 1, recordedFxRate: null, imsFxRate: null, wooScheme: null, imsScheme: null, ...over }
    const client = { cartComparisonResult: { findMany: async () => [row] }, salesOrder: { findUnique: async () => null } } as never
    return (await readComparisonOrder(client, 'so'))!.rows[0]!.partsUnreadable
  }
  assert.deepEqual([await of({}), await of({ parts: 'x' }), await of({ parts: [] }), await of({ parts: [], status: 'SKIPPED' })], [false, true, true, false])
})

test('the orders given up after an error are named, and the new orders judged by an older engine are counted and block nothing', async () => {
  const rows = [
    stored({ salesOrderId: 'broke', status: 'SKIPPED', skipReason: 'not_comparable_error', region: 'GB', engineVersion: ENGINE_VERSION }),
    stored({ engineVersion: ENGINE_VERSION - 1 }), stored({ engineVersion: ENGINE_VERSION - 1, status: 'FAIL', tradeAccount: true }), stored({ engineVersion: ENGINE_VERSION }),
    stored({ engineVersion: ENGINE_VERSION - 1, kind: 'REPLAY' }), stored({ engineVersion: ENGINE_VERSION - 1, status: 'SKIPPED', skipReason: 'cancelled' }),
  ]
  const view = await readComparisonSummary(holding(rows), NOW)
  assert.deepEqual(view.gaveUpOnError, [{ salesOrderId: 'broke', orderNumber: 'broke' }])
  assert.equal(view.olderEngine, 2)
  assert.ok(view.gate.blockers.some((blocker) => /given up after an error/.test(blocker)))
  assert.ok(!view.gate.blockers.some((blocker) => /engine/.test(blocker)))
  const summaryReads: Args[] = []
  const client = { cartComparisonResult: { findMany: async (args: Args) => { summaryReads.push(args); return [] }, findFirst: async () => null }, salesOrder: { findMany: async () => [], count: async () => 0 }, salesOrderLine: { findMany: async () => [] }, setting: { findUnique: async () => null } } as never
  await readComparisonSummary(client, NOW)
  assert.equal(summaryReads[0]!.select!.engineVersion, true)
})
