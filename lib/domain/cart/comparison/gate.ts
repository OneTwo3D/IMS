import { businessDateYmd } from '@/lib/business-date'
import { parseOptionalDateOnly, UTC_DAY_MS } from '@/lib/domain/math/date-window'
import { londonPeriod } from '@/lib/domain/math/london-period'
import type { ComparisonCause, ComparisonStatus } from './classify'
import type { Region } from './region'

/**
 * THE GO/NO-GO COUNT of the cart comparison. Pure. Days are London business days, today included. `ready` is information for the owner: nothing
 * reads it to switch anything on. See docs/cart-engine.md.
 */

export const GATE_DAYS = 30
export const GATE_MIN_ORDERS = 20
export const GATE_LIVE_REGIONS: readonly Region[] = ['GB', 'EU_PRIVATE', 'US']
export const GATE_REPLAY_REGIONS: readonly Region[] = ['EU_BUSINESS', 'CH', 'NO']
/** A comparison row as the count reads it. `region` is null only on a SKIPPED row. */
export type GateRow = {
  salesOrderId: string; kind: 'LIVE' | 'REPLAY'; status: ComparisonStatus; cause: ComparisonCause | null; skipReason: string | null; region: Region | null
  tradeAccount: boolean; currency: string | null; surchargeDiffers: boolean; orderCreatedAt: Date; comparedAt: Date
}
/**
 * `uncomparedOlderThanTwoDays` is null where it is not known. `gaveUp`: LIVE orders of the window that were given up. They do not block, save
 * those of `gaveUpOnError`, given up after an error of the comparison and not judged since.
 * `unreadable`: the rows that cannot be read, which block. The rows given have to hold, besides those of the window, the last failure of each
 * kind, the first LIVE row that `isFirstDayRow` takes and, where there is any LIVE row, one.
 */
export type GateReport = {
  ready: boolean; cleanDays: number; lastFailureDay: string | null
  counts: Record<Region, { live: number; replay: number; needed: number; met: boolean }>
  uncomparedOlderThanTwoDays: number | null; tradeAccount: { compared: number; failed: number }; fixedCurrencyPrice: number; surchargeMismatch: string[]; gaveUp: number
  gaveUpOnError: { salesOrderId: string; kind: string }[]; blockers: string[]
  lastFailure: { salesOrderId: string; kind: string } | null; unreadable: { salesOrderId: string; kind: string }[]
}
/** A linked order not yet compared LIVE; `orderCreatedAt` is null where the IMS holds no creation date. */
export type PendingOrder = { orderCreatedAt: Date | null }
/** `not_started`: no start of the comparison is recorded. Null: a start is recorded that cannot be read. */
export type Pending = PendingOrder[] | 'not_started' | null
export const ALL_REGIONS: readonly Region[] = [...GATE_LIVE_REGIONS, ...GATE_REPLAY_REGIONS, 'OTHER']
const TWO_DAYS_MS = 2 * UTC_DAY_MS
/** The reason a LIVE row holds of an order that was given up (run.ts). */
export const GIVEN_UP_PREFIX = 'not_comparable_'
/** Given up after an error of the comparison itself: a fault of ours that no verdict stands for, so it blocks until the order is judged. */
export const GIVEN_UP_ERROR = `${GIVEN_UP_PREFIX}error`

export type GateWindow = { from: Date; toExclusive: Date; today: Date }

/** The last `GATE_DAYS` London days up to and including today. `today` is the day's label. */
export function gateWindow(now: Date): GateWindow {
  const period = londonPeriod({}, now, GATE_DAYS)
  return { from: period.dateFrom, toExclusive: period.dateToExclusive, today: period.toLabel }
}

type Dated = Pick<GateRow, 'kind' | 'orderCreatedAt' | 'comparedAt'>

/** The instant a row stands for: a LIVE order's creation, a replay's comparison. */
export const rowInstant = (row: Dated): Date => (row.kind === 'LIVE' ? row.orderCreatedAt : row.comparedAt)

export function inGateWindow(row: Dated, window: GateWindow): boolean {
  const at = rowInstant(row)
  return at >= window.from && at < window.toExclusive
}

/** The statuses that are a verdict on the engine. A status that is neither one of these nor `SKIPPED` cannot be read. */
export const JUDGED_STATUSES: ComparisonStatus[] = ['MATCH', 'PASS_INPUT_CHANGED', 'FAIL']

/** Whether a row holds a verdict on the engine: skipped orders say nothing. */
export const isCompared = (row: Pick<GateRow, 'status'>) => JUDGED_STATUSES.includes(row.status)

/** The rows the days can start at: what the report asks the database for, and what the count takes. */
export const FIRST_DAY_ROW: { kind: 'LIVE'; tradeAccount: boolean } = { kind: 'LIVE', tradeAccount: false }
export const isFirstDayRow = (row: GateRow) => row.kind === FIRST_DAY_ROW.kind && row.tradeAccount === FIRST_DAY_ROW.tradeAccount && isCompared(row)

/** How far ahead of `now` a row may be dated: clocks differ a little. */
const FUTURE_SLACK_MS = 5 * 60_000

const datedAhead = (row: GateRow, now: Date) => Math.max(row.orderCreatedAt.getTime(), row.comparedAt.getTime()) > now.getTime() + FUTURE_SLACK_MS

/**
 * A row the count cannot take: an unknown status or kind, a verdict without a known region, or a date ahead of `now`. One dated ahead counts
 * wherever it lies; another one only where it lies in the window.
 */
export function isUnreadable(row: GateRow, window: GateWindow, now: Date): boolean {
  if (datedAhead(row, now)) return true
  const odd = (row.kind !== 'LIVE' && row.kind !== 'REPLAY')
    || (row.status !== 'SKIPPED' && (!isCompared(row) || row.region === null || !ALL_REGIONS.includes(row.region)))
  return odd && inGateWindow(row, window)
}

const dayLabel = (instant: Date) => parseOptionalDateOnly(businessDateYmd(instant))!
const earliest = (days: Date[]) => days.reduce<Date | null>((found, day) => (found === null || day < found ? day : found), null)

/**
 * The row that speaks for each currency's surcharge: its latest compared LIVE row of the window, by the time of the comparison. A run stamps all
 * its rows alike, and then one that differs is taken. The report shows the surcharge and the markup of this row, so that they and the blocker
 * cannot come from different rows.
 */
export function surchargeRows<T extends GateRow>(rows: T[], window: GateWindow, now: Date): Map<string, T> {
  const found = new Map<string, T>()
  for (const row of rows) {
    if (row.kind !== 'LIVE' || !isCompared(row) || datedAhead(row, now) || row.currency === null || row.comparedAt < window.from) continue
    const held = found.get(row.currency)
    if (!held || row.comparedAt > held.comparedAt || (row.comparedAt.getTime() === held.comparedAt.getTime() && row.surchargeDiffers && !held.surchargeDiffers)) found.set(row.currency, row)
  }
  return found
}

const orders = (rows: GateRow[]) => new Set(rows.map((row) => row.salesOrderId)).size

/** `pending`: the orders not yet compared LIVE. */
export function evaluateGate(rows: GateRow[], pending: Pending, now: Date): GateReport {
  const window = gateWindow(now)
  const within = rows.filter((row) => inGateWindow(row, window))
  const unreadable = rows.filter((row) => isUnreadable(row, window, now))
  const compared = within.filter((row) => isCompared(row) && !isUnreadable(row, window, now))
  const own = compared.filter((row) => !row.tradeAccount)
  const trade = compared.filter((row) => row.tradeAccount)

  const failures = rows.filter((row) => row.status === 'FAIL' && !row.tradeAccount)
  const last = failures.reduce<GateRow | null>((found, row) => (found === null || rowInstant(row) > rowInstant(found) ? row : found), null)
  const failed = last === null ? null : dayLabel(rowInstant(last))
  const first = earliest(rows.filter((row) => isFirstDayRow(row) && !isUnreadable(row, window, now)).map((row) => dayLabel(row.orderCreatedAt)))
  // The days after the last failure up to today, and never more than those from the day of the first verdict on a new order to today.
  const since = (day: Date) => Math.round((window.today.getTime() - day.getTime()) / UTC_DAY_MS)
  const cleanDays = first === null ? 0 : Math.max(0, Math.min(since(first) + 1, failed === null ? Infinity : since(failed)))

  const counts = Object.fromEntries(ALL_REGIONS.map((region) => {
    const here = own.filter((row) => row.region === region)
    const live = here.filter((row) => row.kind === 'LIVE')
    const replay = here.filter((row) => row.kind === 'REPLAY')
    const needed = region === 'OTHER' ? 0 : GATE_MIN_ORDERS
    const counted = GATE_REPLAY_REGIONS.includes(region) ? orders(here) : orders(live)
    return [region, { live: orders(live), replay: orders(replay), needed, met: counted >= needed }]
  })) as GateReport['counts']

  const surchargeMismatch = [...surchargeRows(rows, window, now)].flatMap(([currency, row]) => (row.surchargeDiffers ? [currency] : [])).sort()

  const named = (row: GateRow) => ({ salesOrderId: row.salesOrderId, kind: row.kind as string })
  const blockers: string[] = []
  const counted = (count: number, one: string, more: string) => {
    if (count > 0) blockers.push(`${count} ${count === 1 ? one : more}`)
  }
  if (cleanDays < GATE_DAYS) blockers.push(`${GATE_DAYS} days in a row without a failure are needed; ${cleanDays} so far`)
  for (const region of ALL_REGIONS) {
    const { live, needed, met } = counts[region]
    if (met) continue
    blockers.push(GATE_REPLAY_REGIONS.includes(region)
      ? `${region} needs ${needed} orders (live or replayed) in the last ${GATE_DAYS} days; ${orders(own.filter((row) => row.region === region))} so far`
      : `${region} needs ${needed} live orders in the last ${GATE_DAYS} days; ${live} so far`)
  }
  let uncompared: number | null = null
  if (pending === null) blockers.push('the start of the comparison cannot be read, so it is not known which orders are still to be compared')
  else if (pending === 'not_started') {
    if (rows.some((row) => row.kind === 'LIVE')) blockers.push('the start of the comparison is not recorded although new orders have been compared, so it is not known which orders are still to be compared')
    else uncompared = 0
  } else {
    const dated = pending.flatMap((order) => (order.orderCreatedAt === null ? [] : [order.orderCreatedAt.getTime()]))
    const old = dated.filter((at) => now.getTime() - at > TWO_DAYS_MS).length
    const ahead = dated.filter((at) => at > now.getTime()).length
    uncompared = old + ahead
    counted(old, 'order has waited more than two days to be compared', 'orders have waited more than two days to be compared')
    counted(ahead, 'order waiting to be compared is dated in the future', 'orders waiting to be compared are dated in the future')
    counted(pending.length - dated.length, 'order has no creation date, so it cannot be compared', 'orders have no creation date, so they cannot be compared')
  }
  counted(unreadable.length, 'result cannot be read', 'results cannot be read')
  for (const currency of surchargeMismatch) blockers.push(`the surcharge for ${currency} is not Aelia's markup`)
  const broken = within.filter((row) => row.kind === 'LIVE' && row.skipReason === GIVEN_UP_ERROR)
  counted(broken.length,
    'order was given up after an error of the comparison and has not been judged; the report lists it under "Given up after an error"',
    'orders were given up after an error of the comparison and have not been judged; the report lists them under "Given up after an error"')

  return {
    ready: blockers.length === 0, cleanDays, lastFailureDay: failed === null ? null : failed.toISOString().slice(0, 10), counts,
    uncomparedOlderThanTwoDays: uncompared,
    tradeAccount: { compared: orders(trade), failed: orders(trade.filter((row) => row.status === 'FAIL')) },
    fixedCurrencyPrice: orders(own.filter((row) => row.cause === 'fixed_currency_price')), surchargeMismatch,
    gaveUp: orders(within.filter((row) => row.kind === 'LIVE' && row.skipReason?.startsWith(GIVEN_UP_PREFIX))), gaveUpOnError: broken.map(named), blockers,
    lastFailure: last && named(last), unreadable: unreadable.map(named),
  }
}
