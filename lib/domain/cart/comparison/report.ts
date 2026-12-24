import type { Prisma } from '@/app/generated/prisma/client'
import { businessDateYmd } from '@/lib/business-date'
import { readWooFreeShippingMethods, type WooFreeShippingRow } from '@/lib/connectors/woocommerce/cart-reference'
import type { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { createStoredWooPort } from '@/lib/tax/vat-difference-run'
import { freeShippingMismatches, surchargeMismatches, wooMarkupsSource } from '../providers/woo-reference'
import { parseFreeShippingMethods, type FreeShippingFact } from '../quote/free-shipping'
import { CART_FREE_SHIPPING_METHODS_KEY } from '../settings'
import { FAILING_CAUSES, type ComparisonCause } from './classify'
import { comparisonDbPorts, pendingOrderDates } from './db-ports'
import { BASE_CURRENCY } from './from-wc-order'
import { ALL_REGIONS, evaluateGate, gateWindow, inGateWindow, isCompared, rowInstant, type GateReport, type GateRow } from './gate'

/**
 * WHAT THE COMPARISON REPORT SHOWS. Reads only: nothing here writes, starts a run or marks a failure. The summary loads no quote trace and no
 * amounts; the shop is asked only by `readShopSettingsCheck`. No name, address, e-mail or coupon code is read. See docs/cart-engine.md.
 */

export type MatchRate = { matched: number; failed: number }
export type FailingOrder = { salesOrderId: string; orderNumber: string; kind: string; region: string | null; cause: string | null; currency: string | null; day: string; tradeAccount: boolean }
export type ComparisonSummaryView = {
  from: string; to: string; gate: GateReport
  matchRate: { live: MatchRate; replay: MatchRate }
  causes: { cause: string; failing: boolean; live: number; replay: number }[]
  regions: { region: string; matched: number; failed: number }[]
  failing: FailingOrder[]; failingTotal: number
  fxRateDiffers: number
  surchargeUsed: { currency: string; percent: string | null; differs: boolean }[]
  fixedPriceProducts: { sku: string; name: string }[]
}
export type ComparisonRowView = {
  kind: string; status: string; cause: string | null; skipReason: string | null; region: string | null; tradeAccount: boolean; currency: string | null
  orderDay: string; comparedDay: string; parts: { part: string; woo: string | null; ims: string | null; diff: string | null }[]; marks: string[]
  recordedFxRate: string | null; imsFxRate: string | null; fxRateDiffers: boolean; surchargePercent: string | null; surchargeDiffers: boolean
  wooScheme: string | null; imsScheme: string | null; engineVersion: number
  trace: { step: number | null; code: string; detail: Record<string, string> }[]
}
export type ComparisonOrderView = { salesOrderId: string; orderNumber: string; rows: ComparisonRowView[] }
export type ShopSettingsCheck = {
  surcharges: { ok: true; rows: { currency: string; setting: string | null; aelia: string | null; differs: boolean }[] } | { ok: false }
  freeShipping: { ok: true; differences: { id: string; what: string }[] } | { ok: false }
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
  surchargeDiffers: true, surchargePercent: true, fxRateDiffers: true, orderCreatedAt: true, comparedAt: true,
} satisfies Prisma.CartComparisonResultSelect

type SummaryRow = GateRow & { fxRateDiffers: boolean; surchargePercent: { toString: () => string } | null }

const day = (instant: Date) => businessDateYmd(instant)
const rate = (rows: SummaryRow[]): MatchRate => {
  const failed = rows.filter((row) => row.status === 'FAIL').length
  return { matched: rows.length - failed, failed }
}
const isFailingCause = (cause: string) => FAILING_CAUSES.includes(cause as ComparisonCause)

/**
 * The window's rows, with the last failure and the first LIVE row there is (single rows), which the gate needs whatever their age. The orders
 * still to be compared are read FIRST: an order compared while this reads then shows as pending, never as neither.
 */
async function summaryRows(client: typeof db, from: Date) {
  const one = (args: { where: Prisma.CartComparisonResultWhereInput; orderBy: Prisma.CartComparisonResultOrderByWithRelationInput }) =>
    client.cartComparisonResult.findFirst({ ...args, select: SUMMARY_FIELDS })
  const found = [
    ...(await client.cartComparisonResult.findMany({ where: { OR: [{ orderCreatedAt: { gte: from } }, { comparedAt: { gte: from } }] }, select: SUMMARY_FIELDS })),
    await one({ where: { kind: 'LIVE', status: 'FAIL', tradeAccount: false }, orderBy: { orderCreatedAt: 'desc' } }),
    await one({ where: { kind: 'REPLAY', status: 'FAIL', tradeAccount: false }, orderBy: { comparedAt: 'desc' } }),
    await one({ where: { kind: 'LIVE' }, orderBy: { orderCreatedAt: 'asc' } }),
  ]
  return [...new Map(found.flatMap((row) => (row ? [[`${row.salesOrderId}/${row.kind}`, row as unknown as SummaryRow] as const] : []))).values()]
}

export async function readComparisonSummary(client: typeof db, now: Date): Promise<ComparisonSummaryView> {
  const window = gateWindow(now)
  const pending = await pendingOrderDates(client, now)
  const rows = await summaryRows(client, window.from)
  const gate = evaluateGate(rows, pending, now)

  const within = rows.filter((row) => inGateWindow(row, window) && isCompared(row))
  const own = within.filter((row) => !row.tradeAccount)
  const of = (kind: SummaryRow['kind']) => own.filter((row) => row.kind === kind)

  const causes = [...new Set(own.flatMap((row) => row.cause ?? []))].map((cause) => ({
    cause, failing: isFailingCause(cause),
    live: of('LIVE').filter((row) => row.cause === cause).length, replay: of('REPLAY').filter((row) => row.cause === cause).length,
  })).sort((a, b) => Number(b.failing) - Number(a.failing) || b.live + b.replay - a.live - a.replay || a.cause.localeCompare(b.cause))

  const failures = within.filter((row) => row.status === 'FAIL').sort((a, b) => rowInstant(b).getTime() - rowInstant(a).getTime())
  const shown = failures.slice(0, FAILING_LIST_CAP)
  const numbers = shown.length === 0 ? [] : await client.salesOrder.findMany({ where: { id: { in: shown.map((row) => row.salesOrderId) } }, select: { id: true, orderNumber: true } })
  const numberOf = new Map(numbers.map((order) => [order.id, order.orderNumber]))

  const fixed = [...new Set(own.filter((row) => row.cause === 'fixed_currency_price').map((row) => row.salesOrderId))]
  const fixedOrders = fixed.length === 0 ? [] : await client.salesOrder.findMany({
    where: { id: { in: fixed.slice(0, FAILING_LIST_CAP) } }, select: { lines: { select: { product: { select: { sku: true, name: true } } } } },
  })
  const products = new Map(fixedOrders.flatMap((order) => order.lines.flatMap((line) => (line.product ? [[line.product.sku, line.product] as const] : []))))

  const used = new Map<string, SummaryRow>()
  for (const row of within) {
    if (row.kind !== 'LIVE' || row.currency === null || row.currency === BASE_CURRENCY || row.surchargePercent === null) continue
    const held = used.get(row.currency)
    if (!held || row.comparedAt > held.comparedAt) used.set(row.currency, row)
  }

  return {
    from: day(window.from), to: window.today.toISOString().slice(0, 10), gate,
    matchRate: { live: rate(of('LIVE')), replay: rate(of('REPLAY')) },
    causes,
    regions: ALL_REGIONS.map((region) => ({ region, ...rate(own.filter((row) => row.region === region)) })),
    failing: shown.map((row) => ({
      salesOrderId: row.salesOrderId, orderNumber: numberOf.get(row.salesOrderId) ?? row.salesOrderId, kind: row.kind, region: row.region,
      cause: row.cause, currency: row.currency, day: day(rowInstant(row)), tradeAccount: row.tradeAccount,
    })),
    failingTotal: failures.length,
    fxRateDiffers: new Set(own.filter((row) => row.fxRateDiffers).map((row) => row.salesOrderId)).size,
    surchargeUsed: [...used].sort(([a], [b]) => a.localeCompare(b)).map(([currency, row]) => ({
      currency, percent: toDecimal(row.surchargePercent!.toString()).toFixed(), differs: gate.surchargeMismatch.includes(currency),
    })),
    fixedPriceProducts: [...products.values()].map(({ sku, name }) => ({ sku, name })).sort((a, b) => a.sku.localeCompare(b.sku)),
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
      recordedFxRate: row.recordedFxRate?.toString() ?? null, imsFxRate: row.imsFxRate?.toString() ?? null, fxRateDiffers: row.fxRateDiffers,
      surchargePercent: row.surchargePercent?.toString() ?? null, surchargeDiffers: row.surchargeDiffers,
      wooScheme: row.wooScheme, imsScheme: row.imsScheme, engineVersion: row.engineVersion, trace: traceOf(row.trace),
    })),
  }
}

// --- The shop now, asked only when a person asks ---

export function connectedShopSettingsSources(client: typeof db, now: Date): ShopSettingsSources {
  const ports = comparisonDbPorts(client)
  return {
    surcharges: ports.imsSurcharges,
    markups: async () => wooMarkupsSource()(),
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
  return { ok: true, rows: currencies.map((currency) => ({ currency, setting: settings[currency] ?? null, aelia: markups[currency] ?? null, differs: differing.has(currency) })) }
}

async function freeShippingCheck(sources: ShopSettingsSources): Promise<ShopSettingsCheck['freeShipping']> {
  const [setting, rows] = await Promise.all([read<FreeShippingFact>(sources.freeShippingSetting), read(sources.freeShippingRows)])
  if (!setting?.ok || !rows?.ok) return { ok: false }
  return { ok: true, differences: freeShippingMismatches(rows.value, setting) }
}

export async function readShopSettingsCheck(sources: ShopSettingsSources): Promise<ShopSettingsCheck> {
  const [surcharges, freeShipping] = await Promise.all([surchargeCheck(sources), freeShippingCheck(sources)])
  return { surcharges, freeShipping }
}
