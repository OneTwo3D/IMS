import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement, type ReactNode } from 'react'

import { mountClientComponent } from '@/tests/fixtures/render-client-component'

/**
 * Product statuses read the same everywhere (lib/ui/status.ts): the stock count selection window marks every status that is
 * not Active, and the statistics pages show words, never the stored code.
 */
const STATUSES = ['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'] as const
const WORDS: Record<(typeof STATUSES)[number], string> = { DRAFT: 'Draft', ACTIVE: 'Active', EOL: 'End of life', ARCHIVED: 'Archived', COMPONENT: 'Component' }

const passThrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
mock.module('@/components/ui/dialog', {
  namedExports: { Dialog: passThrough, DialogContent: passThrough, DialogHeader: passThrough, DialogTitle: passThrough, DialogFooter: passThrough },
})
mock.module('@/app/actions/stock-counts', {
  namedExports: {
    getStockCountProductCategories: async () => [],
    searchStockCountProducts: async () => ({
      total: STATUSES.length,
      rows: STATUSES.map((status) => ({ id: status, sku: `SKU-${status}`, name: `Part ${status}`, type: 'SIMPLE', lifecycleStatus: status, categoryName: null, onHand: 0, inCount: false })),
    }),
  },
})
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) },
})
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/components/providers/base-currency-provider', { namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) } })
mock.module('@/components/providers/timezone-provider', { namedExports: { useFormatDateTime: () => () => '1 Jan 2026', useTimeZone: () => 'UTC' } })
mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => {} }) } })

const cells = (html: string) => [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, '').trim())

test('the stock count selection window marks every status that is not Active', async () => {
  const { ProductPickerDialog } = await import('@/app/(dashboard)/stock-control/stock-counts/product-picker-dialog')
  const mounted = mountClientComponent(ProductPickerDialog, { title: 'Add', confirmLabel: 'Add', warehouseId: 'w1', onClose: () => {}, onConfirm: () => {} })
  mounted.render()
  mounted.runEffects()
  await new Promise((resolve) => setTimeout(resolve, 400)) // the search is delayed 250 ms
  const html = mounted.render().html
  const options = [...html.matchAll(/<option\b[^>]*>([^<]*)<\/option>/g)].map((m) => m[1])
  for (const label of ['All except archived', 'Archived only', 'All, archived included']) assert.ok(options.includes(label), label)
  const names = cells(html).filter((text) => text.startsWith('Part '))
  assert.deepEqual(names, STATUSES.map((s) => (s === 'ACTIVE' ? 'Part ACTIVE' : `Part ${s}${WORDS[s]}`)))
})

const REPORTS = [
  {
    name: 'Sales Statistics',
    load: async () => (await import('@/app/(dashboard)/analytics/sales-stats/sales-stats-client')).SalesStatsClient,
    props: (rows: unknown[]) => ({
      productStats: { rows, summary: { totalQtySold: 0, totalGrossRevenue: 0, totalDiscounts: 0, totalRefunds: 0, totalRefundsGrossBasis: 0, totalRefundsUnknownBasis: 0, refundBasisComplete: true, totalNetRevenue: 0, totalCogs: 0, totalGrossProfit: 0, avgMarginPct: 0, avgMarginPctBound: 'exact', totalOrders: 0, avgOrderValue: 0 } },
      shipments: [], details: [], invoices: [], refunds: [], aging: [],
    }),
    tab: 'products',
  },
  {
    name: 'Inventory Statistics',
    load: async () => (await import('@/app/(dashboard)/analytics/inventory-stats/inventory-stats-client')).InventoryStatsClient,
    props: (rows: unknown[]) => ({ stockOnHand: rows, movements: [], allocations: [], reorder: [] }),
    tab: 'inv_onhand',
  },
]

for (const report of REPORTS) {
  test(`${report.name} shows the status in words`, async () => {
    const rows = STATUSES.map((status) => ({
      productId: status, sku: `SKU-${status}`, name: status, type: 'SIMPLE', stockUnit: 'pcs', barcode: null, mpn: null, lifecycleStatus: status,
      qtySold: 0, qtyRefunded: 0, netQty: 0, grossRevenue: 0, discounts: 0, refunds: 0, refundsGrossBasis: 0, refundsUnknownBasis: 0, refundBasisComplete: true,
      netRevenue: 0, cogs: 0, grossProfit: 0, marginPct: 0, marginPctBound: 'exact', orderCount: 0, avgOrderValue: 0, salesPrice: null, weight: null,
      warehouse: 'MAIN', warehouseCode: 'MAIN', qtyOnHand: 0, quantity: 0, reserved: 0, available: 0, costValue: 0,
    }))
    const savedViews = [{ id: 'v', name: 'Status', tab: report.tab, columns: ['lifecycleStatus'], filters: [] }]
    const Client = await report.load() as unknown as (props: unknown) => unknown
    const mounted = mountClientComponent(Client, { ...report.props(rows), savedViews })
    await mounted.select(mounted.render().controls.find((c) => c.onChange && c.label.includes('Saved Views')), 'v')
    const shown = cells(mounted.render().html).filter((text) => text !== '')
    assert.deepEqual(shown.slice(0, STATUSES.length).sort(), Object.values(WORDS).sort())
  })
}
