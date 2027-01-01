import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The staff page "Cart comparison": behind its switch and permission, the report, one order, the shop check and the menu link.

let engineOn = true
let engineReadFails = false
let authorized = true
const asked: string[] = []
mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
    usePathname: () => '/sales/cart-comparison',
    notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  },
})
mock.module('next/link', {
  defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children),
})
// The menu's loading mark reads Next's link status, which the stand-in link above does not have.
mock.module('@/components/layout/nav-pending', {
  namedExports: { NavPending: () => null },
})
mock.module('@/lib/domain/cart/settings', {
  namedExports: { isCartEngineEnabled: async () => { if (engineReadFails) throw new Error('setting read failed'); return engineOn } },
})
mock.module('@/lib/auth/server', {
  namedExports: { authorizePage: async (permission: string) => (authorized ? { authorized: true, session: {} } : { authorized: false, permission }) },
})

const counts = Object.fromEntries(['GB', 'EU_PRIVATE', 'US', 'EU_BUSINESS', 'CH', 'NO', 'OTHER'].map((region) => [region, { live: 0, replay: 0, needed: region === 'OTHER' ? 0 : 20, met: region === 'OTHER' }]))
const emptySummary = {
  from: '2026-11-25', to: '2026-12-24',
  gate: {
    ready: false, cleanDays: 0, lastFailureDay: null, counts, uncomparedOlderThanTwoDays: 0, tradeAccount: { compared: 0, failed: 0 },
    fixedCurrencyPrice: 0, surchargeMismatch: [], gaveUp: 0, gaveUpOnError: [], blockers: ['30 days in a row without a failure are needed; 0 so far'], lastFailure: null, unreadable: [],
  },
  lastFailure: null, unreadable: [], unreadableTotal: 0, undated: 0, gaveUpOnError: [], olderEngine: 0,
  notCompared: { live: { skipped: 0, total: 0, ebay: 0, reasons: [] }, replay: { skipped: 0, total: 0, ebay: 0, reasons: [] } },
  matchRate: { live: { matched: 0, failed: 0 }, replay: { matched: 0, failed: 0 } },
  causes: [], regions: [], failing: [], failingTotal: 0, fxRateDiffers: 0, surchargeUsed: [], fixedPriceProducts: [],
  days: 30, comparisonOn: true, latestComparison: '2026-12-23',
}
const fullSummary = {
  ...emptySummary,
  gate: {
    ...emptySummary.gate, cleanDays: 12, lastFailureDay: '2026-12-12', uncomparedOlderThanTwoDays: 3, tradeAccount: { compared: 5, failed: 2 },
    fixedCurrencyPrice: 4, surchargeMismatch: ['NOK'], gaveUp: 6,
    counts: { ...counts, GB: { live: 22, replay: 0, needed: 20, met: true }, CH: { live: 7, replay: 9, needed: 20, met: false } },
    blockers: ['30 days in a row without a failure are needed; 12 so far', 'US needs 20 live orders in the last 30 days; 0 so far', "the surcharge for NOK is not Aelia's markup"],
  },
  lastFailure: { salesOrderId: 'old 1', orderNumber: 'WC-0900' },
  unreadable: [{ salesOrderId: 'odd1', orderNumber: 'WC-0901', kind: 'LIVE' }], unreadableTotal: 1, undated: 2,
  notCompared: {
    live: { skipped: 900, total: 1020, ebay: 7, reasons: [{ reason: 'unmapped_product', count: 900 }] },
    replay: { skipped: 1, total: 10000, ebay: 0, reasons: [{ reason: 'a_new_reason', count: 1 }] },
  },
  matchRate: { live: { matched: 199, failed: 1 }, replay: { matched: 2, failed: 0 } },
  causes: [{ cause: 'shipping_rate', failing: true, live: 1, replay: 0 }, { cause: 'price_changed', failing: false, live: 3, replay: 1 }],
  regions: [{ region: 'GB', matched: 21, failed: 1 }],
  failing: [{ salesOrderId: 'so/1', orderNumber: 'WC-1001', kind: 'LIVE', region: 'GB', cause: 'shipping_rate', currency: 'GBP', day: '2026-12-12', tradeAccount: false }],
  failingTotal: 1, fxRateDiffers: 2,
  surchargeUsed: [{ currency: 'EUR', percent: '2.5', markup: '2.5%', differs: false }, { currency: 'NOK', percent: '3', markup: '2%', differs: true }, { currency: 'USD', percent: null, markup: null, differs: true }, { currency: 'SEK', percent: null, markup: 'none', differs: false }, { currency: 'DKK', percent: '2', markup: null, differs: false }],
  fixedPriceProducts: [{ sku: 'SKU-7', name: 'Fixed thing' }],
}
const row = {
  kind: 'LIVE', status: 'FAIL', cause: 'shipping_rate', skipReason: null, region: 'GB', tradeAccount: true, currency: 'GBP',
  orderDay: '2026-12-12', comparedDay: '2026-12-13',
  parts: [{ part: 'shipping', woo: '3.95', ims: '4.95', diff: '1.00' }, { part: 'total', woo: '24.70', ims: null, diff: null }],
  marks: ['edited_since_order', 'a_new_mark'], recordedFxRate: '1.17', imsFxRate: '1.19', fxRateDiffers: true, surchargePercent: '2.5', surchargeDiffers: true,
  wooScheme: 'uk_vat', imsScheme: 'uk_vat', engineVersion: 3,
  trace: [{ step: 4, code: 'provider_failed', detail: { provider: 'shipping' } }, { step: 1, code: 'converted', detail: {} }, { step: null, code: 'brand_new_code', detail: {} }],
}
const order = { salesOrderId: 'so1', orderNumber: 'WC-1001', rows: [row, { ...row, kind: 'REPLAY', status: 'SKIPPED', cause: null, skipReason: 'not_comparable_error', parts: [], marks: [], trace: [], fxRateDiffers: false, surchargeDiffers: false }] }

let summary: unknown = emptySummary
mock.module('@/app/actions/cart-comparison', {
  namedExports: {
    getCartComparisonSummary: async () => { asked.push('summary'); return summary },
    getCartComparisonOrder: async (id: string) => { asked.push(`order ${id}`); if (id !== 'so1') throw new Error('NEXT_NOT_FOUND'); return order },
    checkCartShopSettings: async () => { asked.push('shop'); return null },
  },
})

const DIR = '@/app/(dashboard)/sales/cart-comparison'
const client = () => import(`${DIR}/comparison-client`)
const texts = () => import(`${DIR}/comparison-texts`)
type Page = (props: { searchParams: Promise<Record<string, string | string[]>> }) => Promise<React.ReactElement>
const open = async (params: Record<string, string | string[]> = {}) => {
  const page = (await import(`${DIR}/page`)).default as Page
  return renderToStaticMarkup(await page({ searchParams: Promise.resolve(params) }))
}
const view = async (changed: Record<string, unknown> = {}) => { summary = { ...fullSummary, ...changed }; return open() }
/** The visible words, without tags. */
const words = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')
const reset = () => { engineOn = true; engineReadFails = false; authorized = true; summary = emptySummary; asked.length = 0 }

test('the page is not found while the switch is off or cannot be read, and reads nothing', async () => {
  reset()
  engineOn = false
  await assert.rejects(open(), /NEXT_NOT_FOUND/)
  engineOn = true
  engineReadFails = true
  await assert.rejects(open({ order: 'so1' }), /NEXT_NOT_FOUND/)
  assert.deepEqual(asked, [])
})

test('the page shows the access refusal without sales, and reads nothing', async () => {
  reset()
  authorized = false
  assert.match(await open(), /data-required-permission="sales"/)
  assert.deepEqual(asked, [])
})

test('opening the page reads the summary and never the shop; its one button is the shop check', async () => {
  reset()
  const html = await open()
  assert.deepEqual(asked, ['summary'])
  assert.deepEqual([...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((match) => words(match[1]!).trim()), ['Check the shop settings now'])
})

test('with nothing compared the match rate says so, never a percentage', async () => {
  reset()
  const html = words(await open())
  assert.match(html, /Not ready/)
  assert.match(html, /no orders yet/)
  assert.doesNotMatch(html, /%/)
})

test('the match rate is per kind and never rounds a failure away', async () => {
  const { rateText } = await texts()
  assert.equal(rateText({ matched: 0, failed: 0 }), 'no orders yet')
  assert.equal(rateText({ matched: 199, failed: 1 }), '99.5% (199 of 200)')
  assert.equal(rateText({ matched: 9999, failed: 1 }), '99.9% (9999 of 10000)')
  assert.equal(rateText({ matched: 2, failed: 0 }), '100% (2 of 2)')
  assert.equal(rateText({ matched: 0, failed: 3 }), '0% (0 of 3)')
  const html = words(await view())
  assert.match(html, /New orders \(live\) 99\.5% \(199 of 200\)/)
  assert.match(html, /Replayed orders 100% \(2 of 2\)/)
})

test('the report shows the count, its blockers, the trade account, given-up and waiting orders', async () => {
  const html = words(await view())
  for (const text of [
    '12 of 30', '12 December 2026', '30 days in a row without a failure are needed; 12 so far', 'United States needs 20 live orders', "surcharge for NOK is not Aelia's markup",
    'Trade account orders: 5 compared, 2 failed', 'Given up: 6', 'Waiting more than two days to be compared, or dated in the future: 3',
  ]) assert.ok(html.includes(text), text)
  assert.match(html, /Switzerland 7 9 20 Not yet/)
  assert.match(html, /United Kingdom 22 0 20 Met/)
  assert.match(html, /25 November 2026 to 24 December 2026/)
})

test('an unreadable start is never shown as no order waiting', async () => {
  const html = words(await view({ gate: { ...fullSummary.gate, uncomparedOlderThanTwoDays: null, blockers: [] } }))
  assert.match(html, /Waiting more than two days to be compared, or dated in the future: not known/)
})

test('ready is said as information that switches nothing on', async () => {
  const html = words(await view({ gate: { ...fullSummary.gate, ready: true, cleanDays: 30, blockers: [] } }))
  assert.match(html, /Ready/)
  assert.doesNotMatch(html, /Not ready/)
  assert.match(html, /switches nothing on/)
})

test('causes, failing orders, the order view link and the notices are shown', async () => {
  const html = await view()
  const text = words(html)
  assert.ok(text.indexOf('The shipping price differs') < text.indexOf('A price has changed since the order'))
  assert.match(html, /href="\/sales\/cart-comparison\?order=so%2F1"/)
  assert.match(text, /WC-1001/)
  assert.match(text, /2 orders were compared with another exchange rate/)
  assert.match(text, /EUR 2\.5% 2\.5% The same as Aelia's markup/)
  assert.match(text, /NOK 3% 2% Not Aelia's markup/)
  // Nothing was recorded where a row holds no markup: that is never read as "the shop states none".
  assert.match(text, /USD none not recorded Not Aelia's markup/)
  assert.match(text, /DKK 2% not recorded The same as Aelia's markup/)
  assert.match(text, /SEK none none The same as Aelia's markup/)
  assert.match(text, /4 orders differ because of a fixed price/)
  assert.match(text, /Fixed thing SKU-7/)
  assert.doesNotMatch(text, /more failing orders/)
  assert.match(words(await view({ failingTotal: 250 })), /There are more failing orders than the ones listed: 250 in all/)
})

test('every table scrolls inside its own box', async () => {
  const html = await view()
  const tables = [...html.matchAll(/<table/g)].length
  assert.ok(tables >= 4, String(tables))
  assert.equal([...html.matchAll(/overflow-auto[^>]*><table/g)].length, tables)
})

test('one order shows both columns per part, the trace by step, the rates and the link to the sales order', async () => {
  reset()
  const html = await open({ order: 'so1' })
  assert.deepEqual(asked, ['order so1'])
  assert.match(html, /href="\/sales\/so1"/)
  assert.match(html, /href="\/sales\/cart-comparison"/)
  const text = words(html)
  assert.match(text, /Part WooCommerce IMS Difference/)
  assert.match(text, /Shipping £3\.95 £4\.95 £1\.00/)
  assert.match(text, /Total £24\.70 not known not known/)
  assert.ok(text.indexOf('Prices converted from GBP') < text.indexOf('A source did not answer'))
  assert.match(text, /brand_new_code/)
  assert.match(text, /a_new_mark/)
  assert.match(text, /another exchange rate.*1\.17.*1\.19/)
  assert.match(text, /Trade account/)
  assert.match(text, /could not be compared/)
  assert.doesNotMatch(html, /<button/)
})

test('an unknown order is not found; a parameter that is no single order shows the report', async () => {
  reset()
  await assert.rejects(open({ order: 'nope' }), /NEXT_NOT_FOUND/)
  await assert.rejects(open({ order: 'x'.repeat(65) }), /NEXT_NOT_FOUND/)
  asked.length = 0
  await open({ order: ['so1', 'so1'] })
  await open({ order: '' })
  assert.deepEqual(asked, ['summary', 'summary'])
})

test('the shop check says what differs, and a source that did not answer is never no difference', async () => {
  const { ShopSettingsResult, askShop } = await client()
  const show = (check: unknown) => words(renderToStaticMarkup(React.createElement(ShopSettingsResult, { check })))
  const unread = show({ surcharges: { ok: false }, freeShipping: { ok: false } })
  assert.match(unread, /Surcharges: could not be read/)
  assert.match(unread, /Free shipping methods: could not be read/)
  assert.doesNotMatch(unread, /no difference/i)
  const same = show({ surcharges: { ok: true, rows: [{ currency: 'EUR', setting: '2.5', aelia: '2.5%', state: 'same' }] }, freeShipping: { ok: true, differences: [], notChecked: [] } })
  assert.match(same, /EUR 2\.5 2\.5% Same/)
  assert.match(same, /no difference between the setting here and the shop's methods that were checked/i)
  assert.doesNotMatch(same, /not checked/i)
  assert.doesNotMatch(same, /not listed/)
  const differs = show({ surcharges: { ok: true, rows: [{ currency: 'NOK', setting: null, aelia: null, state: 'differs' }, { currency: 'SEK', setting: '0', aelia: null, state: 'not_in_shop' }, { currency: 'USD', setting: '2', aelia: '0.02', state: 'no_rate' }] }, freeShipping: { ok: true, differences: [{ id: '12', what: 'countries, minAmount' }, { id: '13', what: 'missing' }], notChecked: ['14'] } })
  assert.match(differs, /SEK 0 none Not in the shop/)
  assert.match(differs, /USD 2 0\.02 Not known: no exchange rate/)
  assert.match(differs, /Method 14 of the shop's rest-of-world zone is not checked/)
  assert.match(show({ surcharges: { ok: true, rows: [] }, freeShipping: { ok: false } }), /neither the shop nor the setting here names a currency other than GBP/i)
  assert.match(differs, /NOK none none Differs/)
  assert.match(differs, /Method 12: the countries differ, the minimum amount differs/)
  assert.match(differs, /Method 13: not in the IMS setting/)

  assert.deepEqual(await askShop(async () => { throw new Error('https://shop.example/?key=secret') }), { check: null, failed: true })
})

test('every cause, skip reason, mark, status, part, region and free shipping difference has a sentence', async () => {
  const t = await texts()
  const source = (file: string) => readFileSync(join(process.cwd(), 'lib/domain/cart', file), 'utf8')
  const quoted = (text: string) => [...text.matchAll(/'([A-Za-z_]+)'/g)].map((match) => match[1]!)
  const between = (file: string, start: RegExp, end: RegExp) => {
    const text = source(file)
    const from = text.search(start)
    assert.ok(from >= 0, String(start))
    const rest = text.slice(from)
    const to = rest.slice(1).search(end)
    assert.ok(to >= 0, String(end))
    return rest.slice(0, to + 1)
  }
  const { FAILING_CAUSES, PASSING_CAUSES } = await import('@/lib/domain/cart/comparison/classify')
  const { COMPARED_PARTS } = await import('@/lib/domain/cart/comparison/compare')
  const { ALL_REGIONS } = await import('@/lib/domain/cart/comparison/gate')
  const skips = [
    ...quoted(between('comparison/from-wc-order.ts', /export type SkipReason/, /export type CaseMark/).replace(/\/\/.*$/gm, '')),
    ...quoted(source('comparison/classify.ts').match(/export type ComparisonSkip = .*/)![0]),
    ...quoted(source('comparison/run.ts').match(/const OWN_STATE.*/)![0]).map((word) => `not_comparable_${word}`),
  ]
  const marks = [
    ...quoted(source('comparison/from-wc-order.ts').match(/export type CaseMark = .*/)![0]),
    ...[...source('comparison/run.ts').matchAll(/\? \['([a-z_]+)'\] : \[\]/g)].map((match) => match[1]!),
  ]
  const differences = [...source('providers/woo-reference.ts').matchAll(/(?:out\.push\(|what: )'([A-Za-z_]+)'/g)].map((match) => match[1]!)
  const lists: [string, (code: string) => string, readonly string[], number][] = [
    ['cause', t.causeText, [...FAILING_CAUSES, ...PASSING_CAUSES], 10],
    ['skip', t.skipText, skips, 28],
    ['mark', t.markText, marks, 5],
    ['status', t.statusText, ['MATCH', 'PASS_INPUT_CHANGED', 'FAIL', 'SKIPPED'], 4],
    ['part', t.partText, COMPARED_PARTS, 7],
    ['region', t.regionText, ALL_REGIONS, 7],
    ['difference', t.differenceText, differences, 6],
  ]
  for (const [name, text, codes, atLeast] of lists) {
    assert.ok(codes.length >= atLeast, `${name}: ${codes.length} codes found`)
    for (const code of codes) {
      const sentence = text(code)
      assert.ok(sentence && sentence !== code && !sentence.includes('_'), `${name} ${code}: ${sentence}`)
    }
    assert.equal(text('a_new_word'), 'a_new_word', name)
    assert.equal(text('constructor'), 'constructor', name)
  }
})

test('every blocker of the count reads as a sentence with region names', async () => {
  const { blockerText } = await texts()
  const { evaluateGate } = await import('@/lib/domain/cart/comparison/gate')
  const now = new Date('2026-12-24T12:00:00Z')
  const differs = { salesOrderId: 'a', kind: 'LIVE' as const, status: 'MATCH' as const, cause: null, skipReason: null, region: 'GB' as const, tradeAccount: false, currency: 'NOK', surchargeDiffers: true, orderCreatedAt: now, comparedAt: now }
  const blockers = [...evaluateGate([differs], null, now).blockers, ...evaluateGate([], [{ orderCreatedAt: new Date('2026-12-01T00:00:00Z') }], now).blockers]
  assert.ok(blockers.length >= 9)
  for (const blocker of blockers) assert.match(blockerText(blocker), /^[A-Z0-9][^_]*\.$/, blocker)
})

test('the sidebar links the page only with the switch on and sales', async () => {
  const { Sidebar } = await import('@/components/layout/sidebar')
  const html = (userRole: string, cartEngineEnabled?: boolean) => renderToStaticMarkup(React.createElement(Sidebar, {
    userRole, cartEngineEnabled, shoppingIntegrationEnabled: false, accountingIntegrationEnabled: false, wmsIntegrationEnabled: false,
  } as React.ComponentProps<typeof Sidebar>))
  const link = 'href="/sales/cart-comparison"'
  for (const role of ['ADMIN', 'MANAGER', 'FINANCE', 'WAREHOUSE', 'READONLY']) assert.ok(html(role, true).includes(link) && html(role, true).includes('Cart comparison'), role)
  for (const off of [html('ADMIN', false), html('ADMIN'), html('SUPPLIER', true)]) assert.ok(!off.includes(link))
})

// --- Fix round 1 ---

test('the orders that were not compared are shown near the top and beside the match rate, never rounded down, eBay apart', async () => {
  reset()
  const text = words(await view())
  const top = text.indexOf('Not compared: new orders 88.3% (900 of 1020), replayed orders 0.1% (1 of 10000)')
  assert.ok(top >= 0 && top < text.indexOf('Days in a row'), text.slice(0, 400))
  const rate = text.slice(text.indexOf('Match rate'), text.indexOf('Differences by cause'))
  assert.match(rate, /A product of the order is not linked to an IMS product\. 900/)
  assert.match(rate, /a_new_reason 0 1/)
  assert.match(rate, /eBay orders, which are not meant to be compared: new 7, replayed 0/)
  const { shareText } = await texts()
  assert.deepEqual([shareText(0, 0), shareText(0, 5), shareText(1, 3), shareText(9999, 10000), shareText(5, 5)],
    ['no orders yet', '0% (0 of 5)', '33.4% (1 of 3)', '99.9% (9999 of 10000)', '100% (5 of 5)'])
})

test('the last failure, the rows that cannot be read and the undated orders can be found', async () => {
  reset()
  const html = await view()
  const text = words(html)
  assert.match(html, /href="\/sales\/cart-comparison\?order=old%201"/)
  assert.match(text, /Results that cannot be read/)
  assert.match(html, /href="\/sales\/cart-comparison\?order=odd1"/)
  assert.match(text, /Linked orders without a creation date, which cannot be placed in time: 2/)
  summary = emptySummary
  assert.doesNotMatch(words(await open()), /Results that cannot be read|without a creation date/)
})

test('an order with a currency or amount that cannot be formatted, or unreadable amounts, still renders', async () => {
  const { ComparisonOrder } = await client()
  const show = (over: object) => words(renderToStaticMarkup(React.createElement(ComparisonOrder, { order: { ...order, rows: [{ ...row, partsUnreadable: false, ...over }] } })))
  // What cannot be formatted is a dash, never a bare number beside a code.
  for (const currency of ['EURO', '']) assert.match(show({ currency }), /Shipping — —/, currency)
  assert.match(show({ parts: [{ part: 'total', woo: '1,20', ims: '1e3', diff: null }] }), /Total — — not known/)
  assert.match(show({ parts: [], partsUnreadable: true }), /The amounts could not be read/)
  assert.doesNotMatch(show({}), /could not be read/)
})

test('a failure without a cause has a sentence, and the new shop differences read as words', async () => {
  const { causeText, differenceText } = await texts()
  assert.equal(causeText('not_known'), 'The cause is not known.')
  assert.equal(differenceText('only_in_setting'), 'in the IMS setting only: the shop has no method of this id')
  assert.equal(differenceText('disabled_in_shop'), 'in the IMS setting, but disabled in the shop')
})

// --- Leftovers of the report review ---

test('the days of the count come from the report, on the page too', async () => {
  reset()
  const text = words(await view({ days: 45 }))
  assert.match(text, /without a failure: 12 of 45/)
  assert.match(text, /Match rate, last 45 days/)
})

test('the page says whether the comparison is on and when it last compared a new order', async () => {
  reset()
  assert.match(words(await view()), /comparison of new orders is switched on\. A new order was last compared on 23 December 2026\./i)
  const off = words(await view({ comparisonOn: false, latestComparison: null }))
  assert.match(off, /comparison of new orders is switched off, so nothing new is compared\. No new order has been compared yet\./i)
})

test('every table is named, and its columns and rows have headers', async () => {
  reset()
  const html = await view()
  const tables = html.match(/<table.*?<\/table>/g) ?? []
  assert.ok(tables.length >= 4)
  for (const table of tables) {
    assert.match(table, /<caption[^>]*>[^<]+<\/caption>/)
    assert.doesNotMatch(table, /<th(?![a-z])(?![^>]*scope=)[^>]*>/)
    assert.match(table, /<th[^>]*scope="row"/)
  }
})

test('the share of orders not compared says what is in it, eBay alone is not "no orders", and waiting counts the dated ahead', async () => {
  reset()
  const onlyEbay = { live: { skipped: 0, total: 0, ebay: 3, reasons: [] }, replay: { skipped: 0, total: 0, ebay: 0, reasons: [] } }
  const text = words(await view({ notCompared: onlyEbay }))
  assert.match(text, /Not compared: new orders eBay orders only, replayed orders no orders yet/)
  assert.match(text, /The share counts trade account orders, which the match rate leaves out\. Orders still waiting and results that cannot be read are in neither\./)
  assert.match(text, /Waiting more than two days to be compared, or dated in the future: 3/)
})

test('orders given up after an error are listed with the way to judge them again, and older engine versions are counted', async () => {
  const gaveUpOnError = [{ salesOrderId: 'so-broke', orderNumber: 'WC-2001' }]
  const html = await view({ gaveUpOnError, olderEngine: 4 })
  assert.match(html, /href="[^"]*so-broke/)
  const text = words(html)
  assert.match(text, /Given up after an error/)
  assert.match(text, /WC-2001/)
  assert.match(text, /npm run cart:compare -- --live --order/)
  assert.match(text, /asks the shipping and duty providers, and a duty request is billed/)
  assert.match(text, /only those given up after an error block/)
  assert.match(text, /New orders judged by an older version of the engine: 4/)
  const none = words(await view({ gaveUpOnError: [], olderEngine: 0 }))
  assert.doesNotMatch(none, /npm run cart:compare|older version of the engine/)
})

test('the words of an order left out for an unmarked product', async () => {
  const { skipText, markText } = await import('@/app/(dashboard)/sales/cart-comparison/comparison-texts')
  assert.equal(skipText('unmarked_free_product'), 'A product of the order has a price of 0 and is not marked as sold free of charge, so the cart engine refuses it.')
  assert.equal(markText('unmarked_free_product'), 'A product of the order has a price of 0 and is not marked as sold free of charge.')
})
