import { z } from 'zod'

/**
 * The dashboard's custom date range. The server refuses with these rules before it reads anything, and the dashboard applies the same ones
 * before it asks, so the person sees the message (a production build hides the text of an error thrown by a Server Action).
 *
 * A date left out is allowed: the range then starts 29 days ago, or ends today.
 */
export const DASHBOARD_MAX_CUSTOM_RANGE_YEARS = 5

const rangeDate = z.union([z.literal(''), z.iso.date().refine((value) => value >= '1900-01-01')]).optional()
const rangeSchema = z.object({ from: rangeDate, to: rangeDate })

/** `YYYY-MM-DD` of a Date's local calendar day. */
function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Why the range cannot be shown, or null when it can. */
export function dashboardCustomRangeError(from: string | undefined, to: string | undefined, now: Date = new Date()): string | null {
  const parsed = rangeSchema.safeParse({ from, to })
  if (!parsed.success) return 'Enter a valid start and end date, from 1900 onwards.'

  const fromDay = parsed.data.from || localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29))
  const toDay = parsed.data.to || localDay(now)
  if (fromDay > toDay) return 'The start date must be on or before the end date.'

  const latestEnd = new Date(`${fromDay}T00:00:00Z`)
  latestEnd.setUTCFullYear(latestEnd.getUTCFullYear() + DASHBOARD_MAX_CUSTOM_RANGE_YEARS)
  if (toDay > latestEnd.toISOString().slice(0, 10)) {
    return `Choose a date range no longer than ${DASHBOARD_MAX_CUSTOM_RANGE_YEARS} years.`
  }
  return null
}
