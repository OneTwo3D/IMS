/** Calendar days of the company's time zone, for the return case lists. */
import { businessDateYmd } from '@/lib/business-date'

function offsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant)
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(instant / 1000) * 1000
}

/** The instant at which the day `ymd` (YYYY-MM-DD) begins in `timeZone`. */
export function dayStart(ymd: string, timeZone: string): Date {
  const midnight = Date.parse(`${ymd}T00:00:00Z`)
  const first = midnight - offsetMs(midnight, timeZone)
  return new Date(midnight - offsetMs(first, timeZone))
}

export const todayStart = (now: Date, timeZone: string): Date => dayStart(businessDateYmd(now, timeZone), timeZone)

/** The start of the day after `ymd`. */
export function nextDayStart(ymd: string, timeZone: string): Date {
  return dayStart(new Date(Date.parse(`${ymd}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10), timeZone)
}
