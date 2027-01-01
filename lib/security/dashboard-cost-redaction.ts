import { hasPermission } from '@/lib/permissions'

/**
 * The dashboard is open to every internal role that holds `dashboard` (Warehouse, Read-only and Finance included),
 * but its COGS, profit, margin, inventory-value and open-PO-value figures are cost figures, gated by `inventory.prices`: the one
 * permission every other cost surface (stock reports, PO prices, product cost layers, product export) uses. Those figures are
 * withheld on the server for everyone else, so a Read-only user cannot read them off the action response even though the page
 * hides the cards.
 */
export function canViewDashboardCostFigures(role: string | null | undefined): boolean {
  return role ? hasPermission(role, 'inventory.prices') : false
}

type KpiCostFields = {
  cogsCurrent: number
  profitCurrent: number
  profitBoundCurrent?: string
  marginCurrent: number
  marginBoundCurrent: string
  cogsComparison: number
  marginComparison: number
  marginBoundComparison: string
  inventoryValue: number
  estimatedCostOrdersCurrent?: number
  unknownCostOrdersCurrent?: number
}
type ChartCostFields = {
  cogs: number
  marginPct: number
  marginPctBound: string
  compCogs: number
  compMarginPct: number
  compMarginPctBound: string
  estimated?: boolean
  compEstimated?: boolean
}

/**
 * The only top-product fields that ever leave the action. An ALLOWLIST: the working row also carries `totalCogs` and
 * the positive-credit sums, and a spread would ship them. `marginPct`/`marginPctBound` are in the list because the
 * visible case needs them; the restricted case overwrites them.
 */
const TOP_PRODUCT_FIELDS = [
  'productId', 'sku', 'name', 'netRevenue', 'refundsNetBasis', 'refundsGrossBasis', 'refundsUnknownBasis', 'refundsUnattributed',
  'refundBasisComplete', 'netRevenueBound', 'qtySold', 'qtyRefunded', 'netQty', 'marginPct', 'marginPctBound',
] as const

export function projectTopProduct<T extends { productId: string; marginPct: number; marginPctBound: string }>(row: T): Pick<T, (typeof TOP_PRODUCT_FIELDS)[number] & keyof T> {
  const out: Record<string, unknown> = {}
  for (const key of TOP_PRODUCT_FIELDS) out[key] = (row as Record<string, unknown>)[key]
  return out as Pick<T, (typeof TOP_PRODUCT_FIELDS)[number] & keyof T>
}

export function redactDashboardCostFigures<
  K extends KpiCostFields,
  C extends ChartCostFields,
  T extends { productId: string; marginPct: number; marginPctBound: string },
>(input: { kpi: K; chartData: C[]; topProducts: T[] }) {
  return {
    kpi: {
      ...input.kpi,
      cogsCurrent: 0,
      profitCurrent: 0,
      ...('profitBoundCurrent' in input.kpi ? { profitBoundCurrent: 'exact' } : {}),
      marginCurrent: 0,
      marginBoundCurrent: 'exact',
      cogsComparison: 0,
      marginComparison: 0,
      marginBoundComparison: 'exact',
      inventoryValue: 0,
      ...('estimatedCostOrdersCurrent' in input.kpi ? { estimatedCostOrdersCurrent: 0, unknownCostOrdersCurrent: 0 } : {}),
    } as K,
    chartData: input.chartData.map((p) => ({
      ...p, cogs: 0, marginPct: 0, marginPctBound: 'exact', compCogs: 0, compMarginPct: 0, compMarginPctBound: 'exact',
      ...('estimated' in p ? { estimated: false, compEstimated: false } : {}),
    }) as C),
    topProducts: input.topProducts.map((p) => ({ ...projectTopProduct(p), marginPct: 0, marginPctBound: 'exact' }) as unknown as T),
  }
}
