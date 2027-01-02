import Link from 'next/link'
import { CalendarDays, Check } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button-variants'
import { ToneBadge } from '@/components/ui/status-badge'
import { BUSINESS_DAY_ZONE_LABEL, businessDateOfIso, businessDateYmd } from '@/lib/business-date'
import { formatCalendarDate } from '@/lib/format-datetime'
import { reportDatePresets } from '@/lib/reports/date-presets'
import { appendParams } from './report-utils'

/**
 * The window a report REALLY used, as the report itself published it (never re-derived from the address, which is empty when
 * the report fell back to its default). A null side is open.
 */
export type ResolvedReportWindow = { dateFrom?: string | null; dateTo?: string | null; asOf?: string }

/** The London day of an as-of report: its `asOf` instant, or, for the finance balances, the end of its window. */
export function reportAsOfDay(resolved: ResolvedReportWindow): string {
  return resolved.asOf ? businessDateOfIso(resolved.asOf) : resolved.dateTo ?? ''
}

/**
 * What the as-of box of a stock report holds: the chosen day, or nothing. With no day chosen the report runs as of this moment,
 * while a day means its END; filling today in would quietly change the figures when the reader only changes another filter.
 */
export function chosenAsOfDay(resolved: ResolvedReportWindow, chosen: string | undefined): string {
  return chosen && !Number.isNaN(Date.parse(chosen)) ? reportAsOfDay(resolved) : ''
}

function day(label: string): string {
  return formatCalendarDate(`${label}T00:00:00.000Z`, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function reportWindowText(resolved: ResolvedReportWindow, mode: 'range' | 'as-of'): string {
  if (mode === 'as-of') return `As of ${day(reportAsOfDay(resolved))}`
  const { dateFrom, dateTo } = resolved
  if (dateFrom && dateTo) return dateFrom === dateTo ? `Period: ${day(dateFrom)}` : `Period: ${day(dateFrom)} – ${day(dateTo)}`
  if (dateFrom) return `Period: from ${day(dateFrom)}`
  if (dateTo) return `Period: up to ${day(dateTo)}`
  return 'Period: all dates'
}

export function ReportWindowChip({ resolved, mode = 'range' }: { resolved: ResolvedReportWindow; mode?: 'range' | 'as-of' }) {
  return (
    <ToneBadge tone="info" icon={CalendarDays} className="mt-1 h-auto whitespace-normal" data-testid="report-window" title={`${BUSINESS_DAY_ZONE_LABEL} days`}>
      {reportWindowText(resolved, mode)}
    </ToneBadge>
  )
}

/** Date-range shortcuts: plain links that set `dateFrom` / `dateTo` in the address, keep every other filter and go back to page 1. */
export function ReportDatePresets({ params, resolved, today = businessDateYmd(new Date()) }: { params: URLSearchParams; resolved: ResolvedReportWindow; today?: string }) {
  return (
    <nav aria-label="Date presets" className="mb-3 flex flex-wrap gap-2">
      {reportDatePresets(today).map((preset) => {
        const active = preset.dateFrom === resolved.dateFrom && preset.dateTo === resolved.dateTo
        return (
          <Link
            key={preset.key}
            href={`?${appendParams(params, { dateFrom: preset.dateFrom, dateTo: preset.dateTo, page: 1 })}`}
            aria-current={active ? 'true' : undefined}
            className={buttonVariants({ variant: active ? 'default' : 'outline', size: 'sm' })}
          >
            {active && <Check aria-hidden="true" className="h-3.5 w-3.5" />}
            {preset.label}
          </Link>
        )
      })}
    </nav>
  )
}
