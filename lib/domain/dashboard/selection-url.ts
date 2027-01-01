/** The dashboard's period and comparison in its address (`/dashboard?period=...&compare=...`). Browser-safe. */
import type { CompareMode, Period } from '@/app/actions/dashboard'
import { dashboardCustomRangeError } from './custom-range'

const PERIODS: readonly string[] = ['today', 'this_week', 'this_month', 'this_quarter', 'this_year', 'this_fy', 'last_7d', 'last_30d', 'last_90d', 'last_365d', 'custom'] satisfies Period[]
const COMPARE_MODES: readonly string[] = ['previous_period', 'previous_year', 'previous_fy'] satisfies CompareMode[]

export type DashboardSelection = { period: Period; compare: CompareMode; from?: string; to?: string }

export const DEFAULT_DASHBOARD_SELECTION: DashboardSelection = { period: 'this_month', compare: 'previous_period' }

/** Anything unknown, and a custom period without a usable range, falls back to the default. */
export function parseDashboardSelection(params: { period?: unknown; compare?: unknown; from?: unknown; to?: unknown }): DashboardSelection {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const compareText = text(params.compare) ?? ''
  const compare = COMPARE_MODES.includes(compareText) ? (compareText as CompareMode) : DEFAULT_DASHBOARD_SELECTION.compare
  const periodText = text(params.period) ?? ''
  const period = PERIODS.includes(periodText) ? (periodText as Period) : DEFAULT_DASHBOARD_SELECTION.period
  if (period !== 'custom') return { period, compare }
  const from = text(params.from)
  const to = text(params.to)
  if (dashboardCustomRangeError(from, to)) return { period: DEFAULT_DASHBOARD_SELECTION.period, compare }
  return { period, compare, from, to }
}

/** The query string for a selection, empty for the default view. */
export function dashboardSelectionQuery(selection: DashboardSelection): string {
  const params = new URLSearchParams()
  if (selection.period !== DEFAULT_DASHBOARD_SELECTION.period) params.set('period', selection.period)
  if (selection.compare !== DEFAULT_DASHBOARD_SELECTION.compare) params.set('compare', selection.compare)
  if (selection.period === 'custom' && selection.from && selection.to) { params.set('from', selection.from); params.set('to', selection.to) }
  const query = params.toString()
  return query ? `?${query}` : ''
}
