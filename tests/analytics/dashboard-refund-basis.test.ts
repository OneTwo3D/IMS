import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * o3d-iigc: the dashboard KPI block built `net = gross - discounts - refunds` where `gross` is made
 * of ex-VAT line totals but `refunds` was every `SalesOrderRefund.totalBase` regardless of the basis
 * stamped on it. A legacy GROSS credit therefore removed its VAT from a figure that never contained
 * VAT, and an unstamped one was subtracted on a guess.
 *
 * The worked example throughout is a £120 taxable order at 20% — £100 net + £20 VAT — credited in
 * full by a legacy GROSS refund. The old arithmetic turned a fully-credited £100 net sale into
 * MINUS £20 of net sales; every figure below is asserted as a specific number for that reason,
 * because the failure mode is a plausible-looking wrong figure, not an exception.
 */

let ROLE = 'ADMIN'

mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: ROLE } }) },
})
mock.module('@/app/actions/settings', {
  namedExports: { getSetting: async () => '04-06' },
})
mock.module('@/lib/display-timezone', {
  namedExports: { getDisplayTimeZone: async () => 'UTC' },
})

// Midday today and midday yesterday, in LOCAL time — the period helpers work in local calendar days.
const NOW = new Date()
const TODAY_NOON = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const YESTERDAY_NOON = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 1, 12)

type RefundFixture = { totalsBasis: string | null; totalBase: number }
type OrderFixture = {
  id: string
  createdAt: Date
  lineTotalBase: number
  cogsBase: number
  refunds: RefundFixture[]
}

function order(o: OrderFixture) {
  return {
    id: o.id,
    externalOrderNumber: null,
    customerName: 'Acme',
    status: 'COMPLETED',
    createdAt: o.createdAt,
    // Ex-VAT contract: no order- or line-level discount, no FX, prices exclusive of VAT, so `gross`
    // is exactly the line total and the refund basis is the only thing under test.
    totalBase: o.lineTotalBase + 10,
    subtotalBase: o.lineTotalBase,
    shippingBase: 0,
    taxBase: 10,
    discountAmount: 0,
    fxRateToBase: 1,
    pricesIncludeVat: false,
    taxRatePercent: 20,
    shoppingLinks: [],
    lines: [{
      cogsBase: o.cogsBase, qty: 1, totalBase: o.lineTotalBase, discountAmount: 0,
      productId: `prod-${o.id}`, sku: `SKU-${o.id}`, description: `Product ${o.id}`,
      taxRate: { rate: 0.2 },
    }],
    // o3d-iigc round 5: the query now selects refund LINES too (Best Sellers is per-product). The
    // header credit is mirrored onto this order's single line, which is what a real refund carries.
    refunds: o.refunds.map((r) => ({ ...r, lines: [{ productId: `prod-${o.id}`, qty: 1, totalBase: r.totalBase }] })),
  }
}

let ORDERS: ReturnType<typeof order>[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: {
        findMany: async (args: { where?: { OR?: unknown; status?: { in?: string[] } } }) => {
          if (args.where?.OR) return ORDERS              // the metrics population
          if (args.where?.status?.in?.includes('DRAFT')) return []  // pending sales KPI
          return []                                      // recent-orders list
        },
      },
      product: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
      salesOrderRefund: { findMany: async () => [] },
      costLayer: { findMany: async () => [] },
    },
  },
})

async function loadDashboard() {
  return (await import('@/app/actions/dashboard')).getDashboardData
}

/** period='today' vs compareMode='previous_period' => current = today, comparison = yesterday. */
function todayVsYesterday() {
  return loadDashboard().then((fn) => fn('today', 'previous_period'))
}

test('a legacy GROSS credit is NOT subtracted from ex-VAT net sales — £150, not £30 (o3d-iigc)', async () => {
  ORDERS = [
    // £100 net sale, credited in full by a £120 VAT-inclusive legacy refund.
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: 'GROSS', totalBase: 120 }] }),
    // £80 net sale with a £30 NET credit — the modern contract, unaffected.
    order({ id: 'B', createdAt: TODAY_NOON, lineTotalBase: 80, cogsBase: 30, refunds: [{ totalsBasis: 'NET', totalBase: 30 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.grossSalesCurrent, 180, 'gross is the ex-VAT line total, untouched by this fix')
  assert.equal(kpi.refundsCurrent, 30, 'only the NET-basis credit is the same unit as net sales')
  assert.equal(kpi.refundsGrossBasisCurrent, 120, 'the legacy credit is reported, not silently dropped')
  assert.equal(kpi.refundsUnknownBasisCurrent, 0)
  assert.equal(kpi.refundBasisCompleteCurrent, false, 'net sales is an upper bound and says so')
  // The whole point: 180 - 30 = 150. The old code computed 180 - (30 + 120) = 30.
  assert.equal(kpi.netSalesCurrent, 150)
  assert.equal(kpi.cogsCurrent, 70)
  assert.equal(kpi.profitCurrent, 80, 'old arithmetic gave -40 here')
  // 80 / 150 = 53.33...%, printed under a ≤, so rounded UP at its one decimal.
  assert.equal(kpi.marginCurrent, 53.4, 'old arithmetic gave -133.3%')
  assert.equal(kpi.avgOrderValue, 75, 'net sales / 2 orders; the old figure was 15')
})

test('a SUB-PENNY unstamped credit still makes net sales an upper bound (o3d-iigc)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: null, totalBase: 0.004 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  // Dust is still value: an epsilon tolerance here would let unstamped rows accumulate into a
  // material amount while net sales still reported itself as exact.
  assert.equal(kpi.refundBasisCompleteCurrent, false)
  assert.equal(kpi.refundsCurrent, 0, 'nothing was placeable on the net basis')
  assert.equal(kpi.refundsUnknownBasisCurrent, 0, 'the amount rounds away, but the FLAG does not')
  assert.equal(kpi.netSalesCurrent, 100, 'the unplaceable credit is not subtracted on a guess')
})

test('an EXACTLY-zero unstamped credit leaves net sales exact (o3d-iigc)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: null, totalBase: 0 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  // Zero is the one amount identical on both bases, so it carries no basis information and must not
  // degrade an otherwise clean period.
  assert.equal(kpi.refundBasisCompleteCurrent, true)
  assert.equal(kpi.netSalesCurrent, 100)
  assert.equal(kpi.refundsUnknownBasisCurrent, 0)
})

test('an unrecognised basis marker is bucketed UNKNOWN, never assumed NET (o3d-iigc)', async () => {
  ORDERS = [
    // Lower case is a different stored literal, not a near-miss to be forgiven.
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 0, refunds: [{ totalsBasis: 'net', totalBase: 25 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.refundsUnknownBasisCurrent, 25)
  assert.equal(kpi.refundsCurrent, 0)
  assert.equal(kpi.netSalesCurrent, 100, 'guessing NET here would have produced 75')
})

test('the comparison period carries its own basis flag, so the change badge can refuse (o3d-iigc)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 0, refunds: [{ totalsBasis: 'NET', totalBase: 10 }] }),
    order({ id: 'C', createdAt: YESTERDAY_NOON, lineTotalBase: 200, cogsBase: 0, refunds: [{ totalsBasis: 'GROSS', totalBase: 240 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.refundBasisCompleteCurrent, true, 'today is clean')
  assert.equal(kpi.refundBasisCompleteComparison, false, 'yesterday holds a legacy credit')
  assert.equal(kpi.netSalesCurrent, 90)
  // 200, not 200 - 240 = -40. The two sides are now on the same footing arithmetically, but the
  // comparison side is an upper bound, which is what the flag exists to say.
  assert.equal(kpi.netSalesComparison, 200)
})

test('a chart bucket whose credits are unplaceable marks its bar an upper bound (o3d-iigc)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 0, refunds: [{ totalsBasis: 'GROSS', totalBase: 120 }] }),
    order({ id: 'C', createdAt: YESTERDAY_NOON, lineTotalBase: 200, cogsBase: 0, refunds: [{ totalsBasis: 'NET', totalBase: 20 }] }),
  ]
  const { chartData } = await todayVsYesterday()

  // period='today' buckets by hour; the order sits at 12:00 local.
  assert.equal(chartData.length, 24)
  const noon = chartData[12]
  assert.equal(noon.netSales, 100, 'old arithmetic gave -20 in this bucket')
  assert.equal(noon.netSalesBound, 'upper')
  assert.equal(noon.compNetSales, 180)
  assert.equal(noon.compNetSalesBound, 'exact')

  // An empty hour has nothing unplaceable and must not be marked.
  assert.equal(chartData[3].netSales, 0)
  assert.equal(chartData[3].netSalesBound, 'exact')
  assert.equal(chartData[3].compNetSalesBound, 'exact')
})

test('an all-NET period is byte-for-byte what it always was (o3d-iigc)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: 'NET', totalBase: 25 }] }),
  ]
  const { kpi } = await todayVsYesterday()

  // The overwhelming majority of periods look like this; nothing about them may change.
  assert.equal(kpi.refundsCurrent, 25)
  assert.equal(kpi.netSalesCurrent, 75)
  assert.equal(kpi.refundBasisCompleteCurrent, true)
  assert.equal(kpi.refundsGrossBasisCurrent, 0)
  assert.equal(kpi.refundsUnknownBasisCurrent, 0)
})

// ---------------------------------------------------------------------------
// o3d-7jfq: TWO OPPOSITE SAME-BASIS CREDITS MUST NOT PRODUCE A `≤`
// ---------------------------------------------------------------------------

test('KPI: opposite GROSS credits cancel to a zero bucket and net sales claims no ceiling (o3d-7jfq)', async () => {
  // A £100 ex-VAT sale credited +£120 and −£120, both stamped GROSS — a credit and its reversal.
  // Neither is placeable on this ex-VAT figure, so `refundsGrossBasisCurrent` is 120 - 120 = 0, and
  // the bound was classified from `refundsGrossBasis + refundsUnknownBasis`. Zero is not negative,
  // so the cards printed "£100 ≤" about a figure whose true value lies anywhere in [-£20, £220].
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [
      { totalsBasis: 'GROSS', totalBase: 120 },
      { totalsBasis: 'GROSS', totalBase: -120 },
    ] }),
  ]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.refundsGrossBasisCurrent, 0, 'the signed bucket really is zero; that is the trap')
  assert.equal(kpi.refundBasisCompleteCurrent, false, 'neither entry could be placed')
  assert.equal(kpi.netSalesCurrent, 100, 'the figure is unchanged — this is about the RELATION')
  assert.equal(kpi.profitCurrent, 60)
  assert.equal(kpi.netSalesBoundCurrent, 'indeterminate')
  assert.equal(kpi.marginBoundCurrent, 'indeterminate')
})

test('KPI: the same period with both entries POSITIVE keeps its sound ≤ (o3d-7jfq control)', async () => {
  // So `indeterminate` cannot be reached by marking everything indeterminate: +£120 and +£120 leave
  // the negative part at zero, the ceiling holds, and the width is the £240 the column reports.
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [
      { totalsBasis: 'GROSS', totalBase: 120 },
      { totalsBasis: 'GROSS', totalBase: 120 },
    ] }),
  ]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.refundsGrossBasisCurrent, 240)
  assert.equal(kpi.netSalesBoundCurrent, 'upper')
})

test('KPI: an all-NET period claims nothing at all (o3d-7jfq control)', async () => {
  ORDERS = [order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: 'NET', totalBase: 25 }] })]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.netSalesBoundCurrent, 'exact')
  assert.equal(kpi.netSalesBoundComparison, 'exact')
})

test('chart bucket + comparison bucket: the cancellation is caught per bucket (o3d-7jfq)', async () => {
  // The chart classifies each bucket from its OWN aggregate, so the defect is per bucket too. Today
  // noon holds the cancelling pair; yesterday noon holds one ordinary £120 gross credit.
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [
      { totalsBasis: 'GROSS', totalBase: 120 },
      { totalsBasis: 'GROSS', totalBase: -120 },
    ] }),
    order({ id: 'C', createdAt: YESTERDAY_NOON, lineTotalBase: 200, cogsBase: 40, refunds: [{ totalsBasis: 'GROSS', totalBase: 120 }] }),
  ]
  const { chartData } = await todayVsYesterday()
  const noon = chartData[12]

  assert.equal(noon.netSales, 100)
  assert.equal(noon.netSalesBound, 'indeterminate')
  // The comparison bucket's unplaced credit is a single positive entry, so its ceiling holds.
  assert.equal(noon.compNetSales, 200)
  assert.equal(noon.compNetSalesBound, 'upper')
  // An empty hour has nothing unplaced at all.
  assert.equal(chartData[3].netSalesBound, 'exact')
})

test('the Cash Bridge marks its two net-derived bars with the RELATION, not a boolean (o3d-7jfq)', async () => {
  ORDERS = [
    order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [
      { totalsBasis: 'GROSS', totalBase: 120 },
      { totalsBasis: 'GROSS', totalBase: -120 },
    ] }),
  ]
  const { kpi } = await todayVsYesterday()
  const { cashBridgeRows } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const bars = new Map(cashBridgeRows(kpi).map((b) => [b.name, b.bound]))

  // The two bars that ARE net-derived carry the period's verdict; the four basis-independent ones
  // stay exact, which is what stops this becoming a page-wide smear.
  assert.equal(bars.get('Net Sales'), 'indeterminate')
  assert.equal(bars.get('Margin'), 'indeterminate')
  assert.equal(bars.get('Gross Sales'), 'exact')
  assert.equal(bars.get('COGS'), 'exact')
  assert.equal(bars.get('Refunds'), 'exact')
  assert.equal(bars.get('Discounts'), 'exact')
})

test('SEC-M15: a Read-only user gets no COGS, profit, margin or inventory value from the dashboard action', async () => {
  ORDERS = [order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [] })]
  try {
    ROLE = 'ADMIN'
    const admin = await todayVsYesterday()
    assert.equal(admin.costFiguresVisible, true)
    assert.equal(admin.kpi.cogsCurrent, 40)
    assert.equal(admin.kpi.marginCurrent, 60)
    assert.equal(admin.topProducts[0].marginPct, 60)
    assert.ok(!('totalCogs' in admin.topProducts[0]), 'working fields never ship, even to Admin')

    for (const role of ['READONLY', 'WAREHOUSE']) {
      ROLE = role
      const d = await todayVsYesterday()
      assert.equal(d.costFiguresVisible, false, role)
      assert.equal(d.kpi.cogsCurrent, 0, role)
      assert.equal(d.kpi.profitCurrent, 0, role)
      assert.equal(d.kpi.marginCurrent, 0, role)
      assert.equal(d.kpi.inventoryValue, 0, role)
      assert.ok(d.chartData.every((c) => c.cogs === 0 && c.marginPct === 0 && c.compCogs === 0 && c.compMarginPct === 0), role)
      assert.ok(d.topProducts.every((t) => t.marginPct === 0), role)
      assert.equal(d.kpi.netSalesCurrent, 100, 'sales figures are not cost data and stay')
      // Allowlist check: no cost-bearing key, at any depth, reaches a restricted role (40 is the order's COGS).
      const costKey = /cogs|totalcogs|profit|margin|inventoryvalue|unitcost/i
      const seen: string[] = []
      const walk = (v: unknown, path: string) => {
        if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`))
        if (v && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) {
            if (costKey.test(k) && !(typeof x === 'number' && x === 0) && !(typeof x === 'string' && x === 'exact')) seen.push(`${path}.${k}=${String(x)}`)
            walk(x, `${path}.${k}`)
          }
        }
      }
      walk({ kpi: d.kpi, chartData: d.chartData, topProducts: d.topProducts, recentOrders: d.recentOrders, incomingPOs: d.incomingPOs }, role)
      assert.deepEqual(seen, [], role)
      assert.ok(d.topProducts.length > 0)
      assert.ok(d.topProducts.every((t) => !('totalCogs' in t) && !('refundsGrossBasisPositive' in t)), role)
    }
  } finally {
    ROLE = 'ADMIN'
  }
})

test('a NEGATIVE-only unplaced credit is a floor on every net-derived figure, and no number moves', async () => {
  ORDERS = [order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [{ totalsBasis: 'GROSS', totalBase: -30 }] })]
  const { kpi, chartData, topProducts } = await todayVsYesterday()
  const noon = chartData[12]
  const top = topProducts[0]

  assert.deepEqual(
    [kpi.netSalesCurrent, kpi.profitCurrent, kpi.marginCurrent, kpi.avgOrderValue, kpi.refundsCurrent, kpi.refundsGrossBasisCurrent],
    [100, 60, 60, 100, 0, -30],
  )
  assert.deepEqual([noon.netSales, noon.marginPct, top.netRevenue, top.marginPct, top.refundsGrossBasis], [100, 60, 100, 60, -30])

  assert.equal(kpi.netSalesBoundCurrent, 'lower')
  assert.equal(kpi.profitBoundCurrent, 'lower')
  assert.equal(noon.netSalesBound, 'lower')
  assert.equal(top.netRevenueBound, 'lower')
  assert.equal(kpi.marginBoundCurrent, 'indeterminate')
  assert.equal(noon.marginPctBound, 'indeterminate')
  assert.equal(top.marginPctBound, 'indeterminate')

  const client = await import('@/app/(dashboard)/dashboard/dashboard-client')
  const bars = new Map(client.cashBridgeRows(kpi).map((b) => [b.name, b]))
  assert.equal(bars.get('Net Sales')!.bound, 'lower')
  assert.equal(bars.get('Margin')!.bound, 'lower')
  assert.match(client.cashBridgeTooltipText(100, bars.get('Net Sales')!, String), /^100 ≥ \(lower bound/)
  assert.match(client.linearBoundTitle(kpi.netSalesBoundCurrent) ?? '', /^Lower bound: /)
  assert.match(client.linearBoundTitle('lower', true) ?? '', /^Lower bound: .*comparison period/)
  assert.match(
    client.bestSellerRevenueTitle(top, (v) => `£${v.toFixed(2)}`) ?? '',
    /^Lower bound: £30\.00 of NEGATIVE credit .*not added back/,
  )
  // Margin never yields `lower` from the producer; the renderers still must not call it anything else.
  const floor = { ...noon, marginPctBound: 'lower' as const }
  assert.match(client.marginChartTooltip(60, 'marginPct', floor, 'now', 'then')[0], /^60\.0% ≥ \(lower bound/)
  assert.match(client.bestSellerMarginTitle({ ...top, marginPctBound: 'lower' }) ?? '', /^Lower bound: /)
})

test('a cost booked on a gift card line is in no cost figure: the card is no sale either', async () => {
  const mixed = order({ id: 'A', createdAt: TODAY_NOON, lineTotalBase: 100, cogsBase: 40, refunds: [] })
  const card = { ...mixed.lines[0]!, id: 'card', productId: 'gift', sku: 'GIFT', totalBase: 25, cogsBase: 7, giftCard: true }
  ORDERS = [{ ...mixed, totalBase: 135, subtotalBase: 125, lines: [...mixed.lines, card] }]
  const { kpi } = await todayVsYesterday()

  assert.equal(kpi.netSalesCurrent, 100)
  assert.equal(kpi.cogsCurrent, 40)
  assert.equal(kpi.profitCurrent, 60)
})
