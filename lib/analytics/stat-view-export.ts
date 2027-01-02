/**
 * The filters and sort of a statistics table, carried to its CSV export so the file holds the rows on screen. The page
 * writes them into the export address and the route applies them with the same functions the table uses. Browser safe.
 */
import { filterAndSortRows, type AnalyticsFilterRule, type AnalyticsSortDir } from '@/lib/analytics/table-filter-sort'

export type StatExportView = { rules: AnalyticsFilterRule[]; sortCol: string | null; sortDir: AnalyticsSortDir }

/**
 * The export address for `type` as the table is shown: `rules` (JSON) only while a filter is set, `sort` and `dir` only
 * while a column is sorted. `sortCol` is the row field the table actually sorts by, not the column's heading key.
 */
export function statExportHref(type: string, view: StatExportView): string {
  const params = new URLSearchParams({ type })
  const rules = view.rules.filter((rule) => rule.value).map(({ field, operator, value }) => ({ field, operator, value }))
  if (rules.length > 0) params.set('rules', JSON.stringify(rules))
  if (view.sortCol) {
    params.set('sort', view.sortCol)
    params.set('dir', view.sortDir)
  }
  return `/api/export/analytics?${params.toString()}`
}

function isRule(value: unknown): value is AnalyticsFilterRule {
  const rule = value as Partial<AnalyticsFilterRule> | null
  return typeof rule?.field === 'string' && typeof rule.operator === 'string' && typeof rule.value === 'string'
}

/** Null when the address carries rules that cannot be read: the export is then refused, never widened to every row. */
export function parseStatExportView(params: URLSearchParams): StatExportView | null {
  const raw = params.get('rules')
  let rules: AnalyticsFilterRule[] = []
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed) || !parsed.every(isRule)) return null
      rules = parsed
    } catch {
      return null
    }
  }
  return { rules, sortCol: params.get('sort') || null, sortDir: params.get('dir') === 'asc' ? 'asc' : 'desc' }
}

export function applyStatExportView<T extends object>(rows: readonly T[], view: StatExportView): T[] {
  return filterAndSortRows(rows, view.rules, view.sortCol, view.sortDir)
}
