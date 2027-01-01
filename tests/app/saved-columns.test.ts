import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { mountClientComponent } from '../fixtures/render-client-component'
import { parseColumnList, savedColumnsCookieName, SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'

// The list pages raised a hydration error on reload: each read localStorage in its useState initialiser, so a
// saved column choice made the browser's first render differ from the server's markup. renderToStaticMarkup takes
// the server snapshot exactly as hydration does, so with a browser stubbed in, its output must not depend on
// localStorage, only on the value the server was given.

mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
    usePathname: () => '/list',
    useSearchParams: () => new URLSearchParams(),
  },
})
mock.module('next/link', {
  defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) =>
    React.createElement('a', { href }, children),
})
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', {
  namedExports: { useFormatDateTime: () => (iso: string) => iso },
})
mock.module('@/app/actions/customers', {
  namedExports: { createCustomer: async () => ({}), updateCustomer: async () => ({}), findCustomerDuplicates: async () => [], importContactsCsv: async () => ({}), anonymiseCustomer: async () => ({}) },
})
mock.module('@/app/actions/products', { namedExports: { bulkDeleteProducts: async () => ({}), bulkDeactivateProducts: async () => ({}) } })
mock.module('@/components/inventory/product-csv-edit-dialog', { namedExports: { ProductCsvEditDialog: () => null } })
mock.module('@/components/sales/so-bulk-actions', { namedExports: { SoBulkActionBar: () => null } })

type Browser = { store: Map<string, string>; cookies: Map<string, string> }

/** Stubs window, localStorage and document.cookie for the length of `run`. */
async function inBrowser(saved: Record<string, string>, run: (browser: Browser) => Promise<void> | void, storageBlocked = false): Promise<void> {
  const browser: Browser = { store: new Map(Object.entries(saved)), cookies: new Map() }
  const stubs: Record<string, unknown> = {
    window: {},
    localStorage: {
      getItem: (key: string) => { if (storageBlocked) throw new Error('blocked'); return browser.store.get(key) ?? null },
      setItem: (key: string, value: string) => { if (storageBlocked) throw new Error('blocked'); browser.store.set(key, value) },
    },
    document: {
      get cookie() { return [...browser.cookies].map(([name, value]) => `${name}=${value}`).join('; ') },
      set cookie(line: string) {
        const [pair] = line.split(';')
        const at = pair!.indexOf('=')
        browser.cookies.set(pair!.slice(0, at), pair!.slice(at + 1))
      },
    },
  }
  const before = Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(stubs)) Object.defineProperty(globalThis, name, { configurable: true, value })
  try {
    await run(browser)
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as Record<string, unknown>)[name]
    }
  }
}

// One row each, so the lists draw their table headers rather than the empty message.
const row = { id: '1', reference: 'PO-1', orderNumber: 'SO-1', supplierName: 'Supplier', customerName: 'Customer', status: 'DRAFT', currency: 'GBP', totalForeign: 1, totalBase: 1, lineCount: 1, itemCount: 1, shipmentStatuses: [], createdAt: '2026-01-01T00:00:00.000Z' }
const orders = { rows: [row], total: 1, page: 1, pageSize: 50, queryTooShort: false, hidesArchived: false, hides: {}, hiddenArchivedCount: 0, hiddenCompletedCount: 0, customFieldFilters: [], appliedCustomField: null }
const customer = { id: 'c1', firstName: 'A', lastName: 'B', fullName: 'A B', email: null, company: null, active: true, orderCount: 0, lifetimeValueBase: 0, currentYearSalesBase: 0, currentYearSalesBound: 'exact', createdAt: '2026-01-01T00:00:00.000Z' }
const product = { id: 'p1', sku: 'SKU-1', name: 'Thing', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', variantCount: 0, totalStock: 0 }

type Case = {
  name: string
  key: string
  /** A saved choice that differs from the default: it adds `adds`. */
  choice: unknown
  adds: string
  element: (savedColumns: string | null) => Promise<React.ReactElement>
}

const CASES: Case[] = [
  {
    name: 'purchase order list', key: SAVED_COLUMNS_KEYS.purchaseOrders, choice: ['reference', 'landedCost'], adds: 'Landed Cost',
    element: async (savedColumns) => {
      const { PoListClient } = await import('@/app/(dashboard)/purchase-orders/po-list-client')
      return React.createElement(PoListClient, { list: orders as never, savedColumns })
    },
  },
  {
    name: 'sales order list', key: SAVED_COLUMNS_KEYS.salesOrders, choice: ['order', 'stockStatus'], adds: 'Stock Status',
    element: async (savedColumns) => {
      const { SoListClient } = await import('@/app/(dashboard)/sales/so-list-client')
      return React.createElement(SoListClient, { list: orders as never, savedColumns })
    },
  },
  {
    name: 'customer list', key: SAVED_COLUMNS_KEYS.customers, choice: { phone: true }, adds: 'Phone',
    element: async (savedColumns) => {
      const { ContactsClient } = await import('@/app/(dashboard)/sales/contacts/contacts-client')
      return React.createElement(ContactsClient, { initialCustomers: [customer] as never, savedColumns })
    },
  },
  {
    name: 'product list', key: SAVED_COLUMNS_KEYS.products, choice: { mpn: true }, adds: 'MPN',
    element: async (savedColumns) => {
      const { ProductTable } = await import('@/components/inventory/product-table')
      return React.createElement(ProductTable, { products: [product] as never, total: 1, page: 1, pageSize: 50, searchParams: {}, savedColumns })
    },
  },
]

for (const c of CASES) {
  test(`${c.name}: the server render and hydration ignore localStorage and follow the cookie value`, async () => {
    const plain = renderToStaticMarkup(await c.element(null))
    await inBrowser({ [c.key]: JSON.stringify(c.choice) }, async () => {
      assert.equal(renderToStaticMarkup(await c.element(null)), plain, 'a saved choice must not change the first render')
      const chosen = renderToStaticMarkup(await c.element(JSON.stringify(c.choice)))
      assert.ok(!plain.includes(c.adds), `"${c.adds}" is not a default column`)
      assert.ok(chosen.includes(c.adds), `the server renders the saved "${c.adds}" column, so there is nothing to change after hydration`)
    })
  })
}

test('a choice is saved to localStorage and the cookie, and both pickers of the product list share it', async () => {
  const { useSavedColumns } = await import('@/lib/react/use-saved-columns')
  const key = SAVED_COLUMNS_KEYS.products
  function Probe() {
    const [stored, save] = useSavedColumns(key, null)
    return React.createElement('button', { onClick: () => save({ mpn: true }) }, String(stored))
  }
  for (const blocked of [false, true]) {
    await inBrowser({}, async (browser) => {
      const mounted = mountClientComponent(Probe, {})
      await mounted.click(mounted.render().controls[0])
      assert.equal(mounted.render().controls[0]!.label, '{"mpn":true}')
      assert.equal(mountClientComponent(Probe, {}).render().controls[0]!.label, '{"mpn":true}', 'another reader of the same key sees it')
      assert.equal(decodeURIComponent(browser.cookies.get(savedColumnsCookieName(key))!), '{"mpn":true}')
      assert.equal(browser.store.get(key), blocked ? undefined : '{"mpn":true}')
    }, blocked)
  }
})

test('a stored column list drops unknown keys and falls back when nothing usable is left', () => {
  const fallback = ['a']
  assert.deepEqual(parseColumnList('["b","gone"]', ['a', 'b'], fallback), ['b'])
  for (const raw of [null, '[]', '["gone"]', '{"b":true}', 'not json']) {
    assert.deepEqual(parseColumnList(raw, ['a', 'b'], fallback), fallback, String(raw))
  }
})

test('every table reads its choice through the shared hook, and every page hands it the cookie value', () => {
  const app = 'app/(dashboard)'
  const tables: [client: string, page: string, key: keyof typeof SAVED_COLUMNS_KEYS][] = [
    [`${app}/purchase-orders/po-list-client.tsx`, `${app}/purchase-orders/page.tsx`, 'purchaseOrders'],
    [`${app}/purchase-orders/[id]/po-detail-client.tsx`, `${app}/purchase-orders/[id]/page.tsx`, 'purchaseOrderLines'],
    [`${app}/sales/so-list-client.tsx`, `${app}/sales/page.tsx`, 'salesOrders'],
    [`${app}/sales/contacts/contacts-client.tsx`, `${app}/sales/contacts/page.tsx`, 'customers'],
    [`${app}/inventory/product-filters.tsx`, `${app}/inventory/page.tsx`, 'products'],
    ['components/inventory/product-table.tsx', `${app}/inventory/page.tsx`, 'products'],
    [`${app}/analytics/product-profitability/product-profitability-client.tsx`, `${app}/analytics/product-profitability/page.tsx`, 'ppReport'],
  ]
  for (const [client, page, key] of tables) {
    const source = readFileSync(client, 'utf8')
    assert.ok(source.includes(`useSavedColumns(SAVED_COLUMNS_KEYS.${key}, savedColumns)`), `${client} uses the shared hook`)
    assert.ok(!source.includes('localStorage.'), `${client} does not read or write the choice itself`)
    assert.ok(readFileSync(page, 'utf8').includes(`readSavedColumns(SAVED_COLUMNS_KEYS.${key})`), `${page} reads the cookie`)
  }
})
