/**
 * The date-range shortcuts of the analytics reports, as inclusive YYYY-MM-DD labels counted from a given "today" (the London
 * business day the reports count in). Pure calendar arithmetic: it decides which dates go into the address, never how a report
 * turns them into a window.
 */
export type ReportDatePreset = { key: string; label: string; dateFrom: string; dateTo: string }

function ymd(year: number, monthIndex: number, day: number): string {
  // Date.UTC rolls an out-of-range month or day over into the neighbouring one (day 0 is the last day of the month before).
  return new Date(Date.UTC(year, monthIndex, day)).toISOString().slice(0, 10)
}

export function reportDatePresets(today: string): ReportDatePreset[] {
  const [year, month, day] = today.split('-').map(Number) as [number, number, number]
  const monthIndex = month - 1
  const lastDays = (days: number): ReportDatePreset => ({ key: `last-${days}-days`, label: `Last ${days} days`, dateFrom: ymd(year, monthIndex, day - days + 1), dateTo: today })
  return [
    lastDays(7),
    lastDays(30),
    lastDays(90),
    { key: 'this-month', label: 'This month', dateFrom: ymd(year, monthIndex, 1), dateTo: today },
    { key: 'last-month', label: 'Last month', dateFrom: ymd(year, monthIndex - 1, 1), dateTo: ymd(year, monthIndex, 0) },
    { key: 'this-year', label: 'This year', dateFrom: ymd(year, 0, 1), dateTo: today },
    { key: 'last-year', label: 'Last year', dateFrom: ymd(year - 1, 0, 1), dateTo: ymd(year - 1, 11, 31) },
  ]
}
