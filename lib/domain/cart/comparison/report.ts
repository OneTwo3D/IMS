import type { Prisma } from '@/app/generated/prisma/client'
import { compareText } from '@/lib/ui/by-product-name'
import { businessDateYmd } from '@/lib/business-date'
import { readWooFreeShippingMethods, type WooFreeShippingRow } from '@/lib/connectors/woocommerce/cart-reference'
import type { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { createStoredWooPort } from '@/lib/tax/vat-difference-run'
import { freeShippingMismatches, surchargeMismatches, uncheckedFreeShipping, wooMarkupsSource } from '../providers/woo-reference'
import { parseFreeShippingMethods, type FreeShippingFact } from '../quote/free-shipping'
import { CART_COMPARISON_SWITCH_KEY, CART_FREE_SHIPPING_METHODS_KEY } from '../settings'
import { comparisonDbPorts, pendingOrderDates, undatedOrderCount } from './db-ports'
import { BASE_CURRENCY } from './from-wc-order'
import { ENGINE_VERSION } from '../quote/types'
import { ALL_REGIONS, FIRST_DAY_ROW, GATE_DAYS, JUDGED_STATUSES, evaluateGate, gateWindow, inGateWindow, isCompared, isUnreadable, rowInstant, surchargeRows, type GateReport, type GateRow } from './gate'

/**
 * WHAT THE COMPARISON REPORT SHOWS. Reads only: nothing here writes, starts a run or marks a failure. The summary loads no quote trace and no
 * amounts; the shop is asked only by `readShopSettingsCheck`. No name, address, e-mail or coupon code is read. See docs/cart-engine.md.
 */

export type MatchRate = { matched: number; failed: number }
export type FailingOrder = { salesOrderId: string; orderNumber: string; kind: string; region: string | null; cause: string | null; currency: string | null; day: string; tradeAccount: boolean }
/** Orders of the window that were not compared. `total`: compared and not compared together. eBay orders are in `ebay` only. */
export type NotCompared = { skipped: number; total: number; ebay: number; reasons: { reason: string; count: number }[] }
export type ComparisonSummaryView = {
  from: string; to: string; gate: GateReport
  /** The number of days of the window, and of clean days the count asks for. */
  days: number
  /** Whether the comparison switch is on, and the day a new order was last compared; the hourly job is switched on apart from it. */
  comparisonOn: boolean; latestComparison: string | null
  matchRate: { live: MatchRate; replay: MatchRate }
  causes: { cause: string; failing: boolean; live: number; replay: number }[]
  regions: { region: string; matched: number; failed: number }[]
  failing: FailingOrder[]; failingTotal: number
  fxRateDiffers: number
  /** New orders given up after an error and not judged since (`gate.gaveUpOnError`), by name. */
  gaveUpOnError: { salesOrderId: string; orderNumber: string }[]
  /** New orders of the window whose verdict is of an older engine version than the one running. Information only. */
  olderEngine: number
  surchargeUsed: { currency: string; percent: string | null; markup: string | null; differs: boolean }[]
  fixedPriceProducts: { sku: string; name: string }[]
  lastFailure: { salesOrderId: string; orderNumber: string } | null
  unreadable: { salesOrderId: string; orderNumber: string; kind: string }[]; unreadableTotal: number
  notCompared: { live: NotCompared; replay: NotCompared }
  undated: number
}
export type ComparisonRowView = {
  kind: string; status: string; cause: string | null; skipReason: string | null; region: string | null; tradeAccount: boolean; currency: string | null
  orderDay: string; comparedDay: string; parts: { part: string; woo: string | null; ims: string | null; diff: string | null }[]; partsUnreadable: boolean; marks: string[]
  recordedFxRate: string | null; imsFxRate: string | null; fxRateDiffers: boolean; surchargePercent: string | null; surchargeDiffers: boolean
  wooScheme: string | null; imsScheme: string | null; engineVersion: number
  trace: { step: number | null; code: string; detail: Record<string, string> }[]
}
export type ComparisonOrderView = { salesOrderId: string; orderNumber: string; rows: ComparisonRowView[] }
/** `not_in_shop`: the shop does not list the currency. `no_rate`: the markup is a plain number and there is no exchange rate to judge it by. */
export type SurchargeState = 'same' | 'differs' | 'not_in_shop' | 'no_rate'
export type ShopSettingsCheck = {
  surcharges: { ok: true; rows: { currency: string; setting: string | null; aelia: string | null; state: SurchargeState }[] } | { ok: false }
  /** `notChecked`: ids of the shop's enabled methods that are compared with nothing. */
  freeShipping: { ok: true; differences: { id: string; what: string }[]; notChecked: string[] } | { ok: false }
}
export type ShopSettingsSources = {
  surcharges: () => Promise<Record<string, string> | null>
  markups: () => Promise<Record<string, string | null>>
  rate: (currency: string) => Promise<string | null>
  freeShippingSetting: () => Promise<FreeShippingFact>
  freeShippingRows: () => Promise<{ ok: true; value: WooFreeShippingRow[] } | { ok: false }>
}
export const FAILING_LIST_CAP = 200

/** The columns of a row the summary takes: never the trace or the amounts. */
const SUMMARY_FIELDS = {
  salesOrderId: true, kind: true, status: true, cause: true, skipReason: true, region: true, tradeAccount: true, currency: true,
  surchargeDiffers: true, surchargePercent: true, shopMarkup: true, fxRateDiffers: true, orderCreatedAt: true, comparedAt: true, engineVersion: true,
} satisfies Prisma.CartComparisonResultSelect

type SummaryRow = GateRow & { engineVersion: number; fxRateDiffers: boolean; surchargePercent: { toString: () => string } | null; shopMarkup: string | null }

const day = (instant: Date) => businessDateYmd(instant)
const rate = (rows: SummaryRow[]): MatchRate => ({
  matched: rows.filter((row) => row.status === 'MATCH' || row.status === 'PASS_INPUT_CHANGED').length,
  failed: rows.filter((row) => row.status === 'FAIL').length,
})
/** The cause of a failure that names none. */
const NO_CAUSE = 'not_known'
const causeOfRow = (row: SummaryRow): string | null => row.cause ?? (row.status === 'FAIL' ? NO_CAUSE : null)

const EBAY_SKIP = 'other_channel'
const orders = (rows: SummaryRow[]) => new Set(rows.map((row) => row.salesOrderId)).size
function notComparedOf(rows: SummaryRow[]): NotCompared {
  const skipped = rows.filter((row) => row.status === 'SKIPPED')
  const own = skipped.filter((row) => row.skipReason !== EBAY_SKIP)
  const reasons = new Map<string, number>()
  for (const row of own) reasons.set(row.skipReason ?? NO_CAUSE, (reasons.get(row.skipReason ?? NO_CAUSE) ?? 0) + 1)
  return {
    skipped: own.length, total: rows.length - (skipped.length - own.length), ebay: skipped.length - own.length,
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  }
}

/**
 * The window's rows, with single rows the gate needs whatever their age: the last failure of each kind, the first LIVE row the days can start
 * at, and any LIVE row. The orders still to be compared are read FIRST: an order compared while this reads then shows as pending, never as
 * neither.
 */
async function summaryRows(client: typeof db, from: Date) {
  const one = (args: { where: Prisma.CartComparisonResultWhereInput; orderBy: Prisma.CartComparisonResultOrderByWithRelationInput }) =>
    client.cartComparisonResult.findFirst({ ...args, select: SUMMARY_FIELDS })
  const found = [
    ...(await client.cartComparisonResult.findMany({ where: { OR: [{ orderCreatedAt: { gte: from } }, { comparedAt: { gte: from } }] }, select: SUMMARY_FIELDS })),
    await one({ where: { kind: 'LIVE', status: 'FAIL', tradeAccount: false }, orderBy: { orderCreatedAt: 'desc' } }),
    await one({ where: { kind: 'REPLAY', status: 'FAIL', tradeAccount: false }, orderBy: { comparedAt: 'desc' } }),
    await one({ where: { ...FIRST_DAY_ROW, status: { in: JUDGED_STATUSES } }, orderBy: { orderCreatedAt: 'asc' } }),
    await one({ where: { kind: 'LIVE' }, orderBy: { orderCreatedAt: 'asc' } }),
  ]
  return [...new Map(found.flatMap((row) => (row ? [[`${row.salesOrderId}/${row.kind}`, row as unknown as SummaryRow] as const] : []))).values()]
}

export async function readComparisonSummary(client: typeof db, now: Date): Promise<ComparisonSummaryView> {
  const window = gateWindow(now)
  const pending = await pendingOrderDates(client, now)
  const rows = await summaryRows(client, window.from)
  const gate = evaluateGate(rows, pending, now)

  const readable = rows.filter((row) => inGateWindow(row, window) && !isUnreadable(row, window, now))
  const within = readable.filter(isCompared)
  const own = within.filter((row) => !row.tradeAccount)
  const of = (kind: SummaryRow['kind']) => own.filter((row) => row.kind === kind)

  const causes = [...new Set(own.flatMap((row) => causeOfRow(row) ?? []))].map((cause) => {
    const here = own.filter((row) => causeOfRow(row) === cause)
    return {
      cause, failing: here.some((row) => row.status === 'FAIL'),
      live: here.filter((row) => row.kind === 'LIVE').length, replay: here.filter((row) => row.kind === 'REPLAY').length,
    }
  }).sort((a, b) => Number(b.failing) - Number(a.failing) || b.live + b.replay - a.live - a.replay || a.cause.localeCompare(b.cause))

  const failures = within.filter((row) => row.status === 'FAIL').sort((a, b) => rowInstant(b).getTime() - rowInstant(a).getTime())
  const shown = failures.slice(0, FAILING_LIST_CAP)
  const unreadable = gate.unreadable.slice(0, FAILING_LIST_CAP)
  const broken = gate.gaveUpOnError.slice(0, FAILING_LIST_CAP)
  const named = [...shown, ...unreadable, ...broken, ...(gate.lastFailure ? [gate.lastFailure] : [])].map((row) => row.salesOrderId)
  const numbers = named.length === 0 ? [] : await client.salesOrder.findMany({ where: { id: { in: named } }, select: { id: true, orderNumber: true } })
  const numberOf = new Map(numbers.map((order) => [order.id, order.orderNumber]))
  const orderNamed = (salesOrderId: string) => ({ salesOrderId, orderNumber: numberOf.get(salesOrderId) ?? salesOrderId })

  const fixed = [...new Set(own.filter((row) => row.cause === 'fixed_currency_price').map((row) => row.salesOrderId))]
  const products = fixed.length === 0 ? [] : await client.product.findMany({
    where: { salesOrderLines: { some: { orderId: { in: fixed } } } }, select: { sku: true, name: true },
  })
  // A skipped or given-up order was not compared, so it does not show that the comparison is working.
  const latest = await client.cartComparisonResult.findFirst({ where: { kind: 'LIVE', status: { in: [...JUDGED_STATUSES] } }, orderBy: { comparedAt: 'desc' }, select: { comparedAt: true } })
  const switchRow = await client.setting.findUnique({ where: { key: CART_COMPARISON_SWITCH_KEY } })
  const used = [...surchargeRows(rows, window, now)].filter(([currency]) => currency !== BASE_CURRENCY)

  return {
    from: day(window.from), to: window.today.toISOString().slice(0, 10), gate, days: GATE_DAYS,
    comparisonOn: switchRow?.value === 'true', latestComparison: latest ? day(latest.comparedAt) : null,
    matchRate: { live: rate(of('LIVE')), replay: rate(of('REPLAY')) },
    causes,
    regions: ALL_REGIONS.map((region) => ({ region, ...rate(own.filter((row) => row.region === region)) })),
    failing: shown.map((row) => ({
      salesOrderId: row.salesOrderId, orderNumber: numberOf.get(row.salesOrderId) ?? row.salesOrderId, kind: row.kind, region: row.region,
      cause: row.cause, currency: row.currency, day: day(rowInstant(row)), tradeAccount: row.tradeAccount,
    })),
    failingTotal: failures.length,
    fxRateDiffers: new Set(own.filter((row) => row.fxRateDiffers).map((row) => row.salesOrderId)).size,
    gaveUpOnError: broken.map(({ salesOrderId }) => orderNamed(salesOrderId)),
    olderEngine: orders(within.filter((row) => row.kind === 'LIVE' && row.engineVersion < ENGINE_VERSION)),
    surchargeUsed: used.sort(([a], [b]) => a.localeCompare(b)).map(([currency, row]) => ({
      currency, percent: row.surchargePercent === null ? null : toDecimal(row.surchargePercent.toString()).toFixed(), markup: row.shopMarkup,
      differs: row.surchargeDiffers,
    })),
    fixedPriceProducts: products.map(({ sku, name }) => ({ sku, name })).sort((a, b) => compareText(a.name, b.name) || a.sku.localeCompare(b.sku)),
    lastFailure: gate.lastFailure && orderNamed(gate.lastFailure.salesOrderId),
    unreadable: unreadable.map(({ salesOrderId, kind }) => ({ ...orderNamed(salesOrderId), kind })), unreadableTotal: gate.unreadable.length,
    notCompared: { live: notComparedOf(readable.filter((row) => row.kind === 'LIVE')), replay: notComparedOf(readable.filter((row) => row.kind === 'REPLAY')) },
    undated: await undatedOrderCount(client),
  }
}

// --- One order ---

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const partsOf = (value: unknown): ComparisonRowView['parts'] =>
  list(value).map(record).map((part) => ({ part: String(part.part), woo: textOrNull(part.woo), ims: textOrNull(part.ims), diff: textOrNull(part.diff) }))

/** The entries of the redacted quote's trace; nothing else of the quote is handed on. */
const traceOf = (value: unknown): ComparisonRowView['trace'] => list(record(value).trace).map(record).map((entry) => ({
  step: typeof entry.step === 'number' ? entry.step : null, code: String(entry.code),
  detail: Object.fromEntries(Object.entries(record(entry.detail)).map(([key, detail]) => [key, typeof detail === 'object' ? JSON.stringify(detail) : String(detail)])),
}))

/** Null where there is no comparison of this order. */
export async function readComparisonOrder(client: typeof db, salesOrderId: string): Promise<ComparisonOrderView | null> {
  const rows = await client.cartComparisonResult.findMany({ where: { salesOrderId }, orderBy: { kind: 'asc' } })
  if (rows.length === 0) return null
  const order = await client.salesOrder.findUnique({ where: { id: salesOrderId }, select: { orderNumber: true } })
  return {
    salesOrderId, orderNumber: order?.orderNumber ?? salesOrderId,
    rows: rows.map((row) => ({
      kind: row.kind, status: row.status, cause: row.cause, skipReason: row.skipReason, region: row.region, tradeAccount: row.tradeAccount, currency: row.currency,
      orderDay: day(row.orderCreatedAt), comparedDay: day(row.comparedAt), parts: partsOf(row.parts), marks: list(row.marks).map(String),
      partsUnreadable: !Array.isArray(row.parts) || (row.status !== 'SKIPPED' && row.parts.length === 0),
      recordedFxRate: row.recordedFxRate?.toString() ?? null, imsFxRate: row.imsFxRate?.toString() ?? null, fxRateDiffers: row.fxRateDiffers,
      surchargePercent: row.surchargePercent?.toString() ?? null, surchargeDiffers: row.surchargeDiffers,
      wooScheme: row.wooScheme, imsScheme: row.imsScheme, engineVersion: row.engineVersion, trace: traceOf(row.trace),
    })),
  }
}

// --- The shop now, asked only when a person asks ---

export function connectedShopSettingsSources(client: typeof db, now: Date, markupDeps: Parameters<typeof wooMarkupsSource>[0] = {}): ShopSettingsSources {
  const ports = comparisonDbPorts(client)
  return {
    surcharges: ports.imsSurcharges,
    markups: async () => wooMarkupsSource({ ...markupDeps, strict: true })(),
    rate: (currency) => ports.imsFxRate(currency, now),
    freeShippingSetting: async () => parseFreeShippingMethods((await client.setting.findUnique({ where: { key: CART_FREE_SHIPPING_METHODS_KEY } }))?.value ?? null),
    freeShippingRows: async () => readWooFreeShippingMethods(createStoredWooPort()),
  }
}

/** A source that throws says nothing: what it threw is dropped, as it can hold an address or a key. */
async function read<T>(source: () => Promise<T>): Promise<T | null> {
  try {
    return await source()
  } catch {
    return null
  }
}

async function surchargeCheck(sources: ShopSettingsSources): Promise<ShopSettingsCheck['surcharges']> {
  const [settings, markups] = await Promise.all([read(sources.surcharges), read(sources.markups)])
  // An answer without a single currency is no answer: it would otherwise read as "no difference".
  if (!settings || !markups || Object.keys(markups).length === 0) return { ok: false }
  const currencies = [...new Set([...Object.keys(settings), ...Object.keys(markups)])].filter((currency) => currency !== BASE_CURRENCY).sort()
  const rates: Record<string, string> = {}
  for (const currency of currencies) {
    const found = await read(() => sources.rate(currency))
    if (found !== null) rates[currency] = found
  }
  const differing = new Set(surchargeMismatches(markups, settings, currencies, rates).map((mismatch) => mismatch.currency))
  const stateOf = (currency: string): SurchargeState => {
    if (!Object.hasOwn(markups, currency)) return 'not_in_shop'
    if (!differing.has(currency)) return 'same'
    const markup = markups[currency]
    return typeof markup === 'string' && /^\d+(\.\d+)?$/.test(markup) && rates[currency] === undefined ? 'no_rate' : 'differs'
  }
  return { ok: true, rows: currencies.map((currency) => ({ currency, setting: settings[currency] ?? null, aelia: markups[currency] ?? null, state: stateOf(currency) })) }
}

async function freeShippingCheck(sources: ShopSettingsSources): Promise<ShopSettingsCheck['freeShipping']> {
  const [setting, rows] = await Promise.all([read<FreeShippingFact>(sources.freeShippingSetting), read(sources.freeShippingRows)])
  if (!setting?.ok || !rows?.ok) return { ok: false }
  return { ok: true, differences: freeShippingMismatches(rows.value, setting), notChecked: uncheckedFreeShipping(rows.value) }
}

export async function readShopSettingsCheck(sources: ShopSettingsSources): Promise<ShopSettingsCheck> {
  const [surcharges, freeShipping] = await Promise.all([surchargeCheck(sources), freeShippingCheck(sources)])
  return { surcharges, freeShipping }
}
