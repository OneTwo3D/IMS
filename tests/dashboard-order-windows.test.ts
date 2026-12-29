import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The dashboard reads sales orders for the windows it shows, not everything since the oldest of them: an old one-day custom range must not
 * load every order since. The figures must be what the single open-ended query gave, so each case is run both ways and compared.
 */

type Range = { gte?: Date; lte?: Date }
type Where = { createdAt?: Range; externalCreatedAt?: Range | null; AND?: Where | Where[]; OR?: Where[] }

const within = (value: Date, range: Range) => !(range.gte && value < range.gte) && !(range.lte && value > range.lte)

/** Applies the date conditions of a where clause (no fixture has a shop date); every other condition is taken as met. */
function matches(where: Where, createdAt: Date): boolean {
  if (where.externalCreatedAt) return false
  if (where.createdAt && !within(createdAt, where.createdAt)) return false
  if (where.AND && ![where.AND].flat().every((w) => matches(w, createdAt))) return false
  // An OR of conditions that name no date (the invoiced basis) is met.
  if (where.OR && !where.OR.some((w) => matches(w, createdAt))) return false
  return true
}

function floorsOf(where: Where): number[] {
  const own = [where.createdAt?.gte, where.externalCreatedAt?.gte].flatMap((d) => (d ? [d.getTime()] : []))
  return [...own, ...[where.AND ?? [], where.OR ?? []].flat().flatMap(floorsOf)]
}

const NOW = new Date()
const noon = (year: number, month: number, day: number) => new Date(year, month, day, 12)

function order(id: string, createdAt: Date, value: number) {
  return {
    id, externalOrderNumber: null, orderNumber: id, customerName: 'Acme', status: 'COMPLETED', createdAt,
    outsideImsFulfilmentAt: null, shipments: [], totalBase: value, subtotalBase: value, shippingBase: 1, discountAmount: 0,
    fxRateToBase: 1, pricesIncludeVat: false, taxRatePercent: 20, shoppingLinks: [],
    lines: [{ cogsBase: value / 2, qty: 1, totalBase: value, discountAmount: 0, productId: `p${value % 7}`, sku: 'S', description: 'P', taxRate: { rate: 0.2 } }],
    refunds: [],
  }
}

// One order every third day for the last eight years, plus a few very old ones.
const ORDERS = [
  ...Array.from({ length: 975 }, (_, i) => order(`r${i}`, noon(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - i * 3), 10 + (i % 13))),
  order('before-1900', noon(1899, 11, 31), 11),
  order('new-year-1900', noon(1900, 0, 1), 22),
  order('between', noon(1950, 5, 15), 33),
]

let singleQuery = false
let lastWhere: Where = {}
let lastLoaded: string[] = []

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: {
        findMany: async (args: { where?: Where; select?: { lines?: unknown } }) => {
          if (!args.select?.lines) return []
          lastWhere = args.where!
          const floor = Math.min(...floorsOf(args.where!))
          const rows = ORDERS.filter((o) => (singleQuery ? o.createdAt.getTime() >= floor : matches(args.where!, o.createdAt)))
          lastLoaded = rows.map((o) => o.id)
          return rows
        },
      },
      product: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
      salesOrderRefund: { findMany: async () => [] },
      costLayer: { findMany: async () => [] },
      shoppingSyncLog: { findMany: async () => [] },
      setting: { findUnique: async () => null, findMany: async () => [] },
    },
  },
})

async function load(period: string, compare: string, from?: string, to?: string) {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  return getDashboardData(period as never, compare as never, from, to)
}

test('an old one-day range loads its own windows and the recent two years, nothing between', async () => {
  singleQuery = false
  const data = await load('custom', 'previous_period', '1900-01-01', '1900-01-01')
  assert.ok(lastLoaded.includes('new-year-1900'), 'the selected period')
  assert.ok(lastLoaded.includes('before-1900'), 'the comparison period')
  assert.ok(lastLoaded.includes('r0'), 'the recent two years')
  assert.ok(!lastLoaded.includes('between'), 'an order between the windows')
  assert.ok(!lastLoaded.includes('r600'), 'an order about five years old')
  assert.equal(data.kpi.ordersCurrent, 1)
  assert.equal(data.kpi.ordersComparison, 1)
  assert.equal(matches(lastWhere, noon(1950, 5, 15)), false)
})

test('the invoiced-revenue conditions are kept alongside the date windows', async () => {
  const { INVOICED_ORDER_WHERE } = await import('@/lib/domain/sales/invoiced-revenue-basis')
  await load('this_month', 'previous_period')
  const where = lastWhere as unknown as Record<string, unknown>
  assert.deepEqual(where.status, INVOICED_ORDER_WHERE.status)
  assert.deepEqual(where.OR, INVOICED_ORDER_WHERE.OR)
})

const daysAgo = (n: number) => {
  const d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const RANGES: Array<[string, string?, string?]> = [
  ...['today', 'this_week', 'this_month', 'this_quarter', 'this_year', 'this_fy', 'last_7d', 'last_30d', 'last_90d', 'last_365d'].map((p) => [p] as [string]),
  ['custom', daysAgo(0), daysAgo(0)],
  ['custom', daysAgo(45), daysAgo(10)],
  ['custom', daysAgo(400), daysAgo(200)],
  ['custom', daysAgo(1700), daysAgo(1500)],
  ['custom', daysAgo(1825), daysAgo(0)],
  ['custom', daysAgo(2400), daysAgo(2399)],
  ['custom', daysAgo(2500), daysAgo(2450)],
]

for (const compare of ['previous_period', 'previous_year', 'previous_fy']) {
  test(`figures are the same as from the single open-ended query, against the ${compare}`, async () => {
    for (const [period, from, to] of RANGES) {
      singleQuery = true
      const before = await load(period, compare, from, to)
      singleQuery = false
      const after = await load(period, compare, from, to)
      assert.deepStrictEqual(after, before, `${period} ${from ?? ''} ${to ?? ''}`)
    }
  })
}
