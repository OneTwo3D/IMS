import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { quickEntries } from '../../components/layout/nav-model.ts'
import { hasPermission, ROLES } from '../../lib/permissions.ts'
import { buildPalette, enterAction, enterTarget, queuedEnterTarget } from '../../lib/shell/search-palette.ts'
import { isSearchShortcut, type ShortcutContext, type ShortcutKey } from '../../lib/shell/search-shortcut.ts'
import type { SearchGroup } from '../../lib/shell/global-search.ts'

const flags = { shoppingIntegrationEnabled: true, accountingIntegrationEnabled: true, wmsIntegrationEnabled: true, returnCasesEnabled: true }

test('a supplier is offered no pages and no actions', () => {
  assert.deepEqual(quickEntries('SUPPLIER', flags), [])
})

test('"New" actions need the permission to create, and pages the permission of their menu', () => {
  const NEEDS = { 'New sales order': 'sales.create', 'New purchase order': 'purchasing.create', 'New product': 'inventory.edit', 'New stock adjustment': 'stock_control.adjust' } as const
  for (const role of ROLES.filter((r) => r !== 'SUPPLIER')) {
    const entries = quickEntries(role, flags)
    const actions = entries.filter((e) => e.kind === 'new').map((e) => e.label).sort()
    assert.deepEqual(actions, Object.entries(NEEDS).filter(([, p]) => hasPermission(role, p)).map(([label]) => label).sort(), role)
    const hrefs = entries.map((e) => e.href)
    assert.equal(hrefs.includes('/settings/users'), hasPermission(role, 'settings'), role)
    assert.equal(hrefs.includes('/stock-control/transfers'), hasPermission(role, 'stock_control'), role)
    assert.equal(hrefs.includes('/sync'), hasPermission(role, 'sync'), role)
    assert.equal(hrefs.includes('/activity'), hasPermission(role, 'activity_log'), role)
  }
})

test('every page the sidebar names directly is offered to an administrator', () => {
  const offered = new Set(quickEntries('ADMIN', flags).map((e) => e.href))
  const sidebar = readFileSync('components/layout/sidebar.tsx', 'utf8')
  const staffNav = sidebar.slice(sidebar.indexOf('homeHref="/dashboard"'))
  const named = [...staffNav.matchAll(/<NavItem href="(\/[^"]*)"/g)].map((m) => m[1])
  assert.ok(named.length >= 6, 'control: the sidebar\'s own entries were found')
  assert.deepEqual(named.filter((href) => !offered.has(href)), [])
})

const groups: SearchGroup[] = [
  { key: 'products', title: 'Products', moreHref: '/inventory?search=501', hits: [{ id: 'p1', label: 'Reel', detail: 'SKU-1', href: '/inventory/p1', exact: true }] },
]
const inexact: SearchGroup[] = [{ ...groups[0], hits: [{ ...groups[0].hits[0], exact: false }] }]
const entries = quickEntries('ADMIN', flags)

test('Enter opens the exact record; without one, the list; without records, the page that was typed', () => {
  assert.equal(enterTarget(buildPalette(groups, entries, '501'), '501'), '/inventory/p1')
  assert.equal(enterTarget(buildPalette(inexact, entries, '501'), '501'), '/inventory?search=501')
  assert.equal(enterTarget(buildPalette([], entries, 'analytics transfers'), 'analytics transfers'), '/analytics/transfers')
  assert.equal(enterTarget(buildPalette([], entries, 'new purchase'), 'new purchase'), '/purchase-orders?create=1')
  assert.equal(enterTarget(buildPalette([], entries, ''), ''), null)
  assert.equal(enterTarget(buildPalette([], entries, 'qqqq'), 'qqqq'), null)
})

const press = (query: string, over: Partial<Parameters<typeof enterAction>[0]> = {}) =>
  enterAction({ selected: undefined, query, entries, palette: buildPalette([], entries, query), loading: true, error: null, ...over })
const newPurchaseOrder = { type: 'open', href: '/purchase-orders?create=1' }

test('while loading, an entry named in full opens at once', () => {
  assert.deepEqual(press('new purchase order'), newPurchaseOrder)
  assert.deepEqual(press('  New Purchase ORDER '), newPurchaseOrder)
  // Two entries share this label: the first listed.
  assert.deepEqual(press('stock counts'), { type: 'open', href: '/stock-control/stock-counts' })
})

test('while loading, a partial match waits, then the exact record wins', () => {
  assert.deepEqual(press('new purch'), { type: 'wait' })
  assert.equal(queuedEnterTarget({ q: 'new purch', groups: [] }, entries, 'new purch'), '/purchase-orders?create=1')
  assert.equal(queuedEnterTarget({ q: 'new purch', groups }, entries, 'new purch'), '/inventory/p1')
})

test('while loading, the entry moved to with the arrow keys opens at once', () => {
  const [selected] = buildPalette([], entries, 'new purch')[0].options
  assert.deepEqual(press('new purch', { selected }), newPurchaseOrder)
})

test('a scanned barcode waits for the answer and opens its record', () => {
  assert.deepEqual(press('5012345678900'), { type: 'wait' })
  assert.equal(queuedEnterTarget({ q: '5012345678900', groups }, entries, '5012345678900'), '/inventory/p1')
})

test('a failed or rate-limited search opens nothing for a waiting Enter', () => {
  for (const error of ['failed', 'busy', 'expired'] as const) {
    for (const q of ['new purch', '5012345678900']) assert.equal(queuedEnterTarget({ q, groups: [], error }, entries, q), null, `${error} ${q}`)
  }
})

test('after a failed search Enter retries, but an entry named in full still opens', () => {
  assert.deepEqual(press('new purch', { loading: false, error: 'failed' }), { type: 'retry' })
  assert.deepEqual(press('new purch', { loading: false, error: 'expired' }), { type: 'none' })
  assert.deepEqual(press('new purchase order', { loading: false, error: 'busy' }), newPurchaseOrder)
})

test('once answered, a record comes before an entry named in full', () => {
  assert.deepEqual(press('new purchase order', { loading: false, palette: buildPalette(groups, entries, 'new purchase order') }), { type: 'open', href: '/inventory/p1' })
})

test('an empty box offers the actions; each record group ends with "See all"', () => {
  assert.deepEqual(buildPalette([], entries, '').map((s) => s.title), ['New'])
  const [products] = buildPalette(groups, [], '501')
  assert.deepEqual(products.options.map((o) => o.label), ['Reel', 'See all in Products'])
})

const key = (over: Partial<ShortcutKey>): ShortcutKey => ({ key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, repeat: false, ...over })
const at = (over: Partial<ShortcutContext> = {}): ShortcutContext => ({ tag: 'BODY', editor: false, dialogOpen: false, mac: false, ...over })

test('Ctrl/Cmd-K opens the search, but not from an editor, a dialog, or where the key already means something', () => {
  assert.equal(isSearchShortcut(key({}), at()), true)
  assert.equal(isSearchShortcut(key({ ctrlKey: false, metaKey: true }), at({ mac: true })), true)
  assert.equal(isSearchShortcut(key({}), at({ tag: 'INPUT' })), true)
  assert.equal(isSearchShortcut(key({}), at({ tag: 'INPUT', mac: true })), false)
  assert.equal(isSearchShortcut(key({}), at({ tag: 'TEXTAREA' })), false)
  assert.equal(isSearchShortcut(key({}), at({ editor: true })), false)
  assert.equal(isSearchShortcut(key({}), at({ dialogOpen: true })), false)
  assert.equal(isSearchShortcut(key({ defaultPrevented: true }), at()), false)
  assert.equal(isSearchShortcut(key({ shiftKey: true }), at()), false)
  assert.equal(isSearchShortcut(key({ ctrlKey: false }), at()), false)
})

test('"/" opens it only when nothing is being typed', () => {
  assert.equal(isSearchShortcut(key({ key: '/', ctrlKey: false }), at()), true)
  assert.equal(isSearchShortcut(key({ key: '/', ctrlKey: false }), at({ tag: 'INPUT' })), false)
})
