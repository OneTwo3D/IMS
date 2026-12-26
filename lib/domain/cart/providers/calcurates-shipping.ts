/**
 * SHIPPING PRICES FROM CALCURATES, asked as the shop's plugin asks: the request body it builds, reduced to what the shop's rules read, and
 * the answer read the way it reads it (ids, names, order, courier key).
 *
 * Nothing is asked where the answer would be a wrong price: no country or postcode (`calcurates_no_address`), a product whose origins the
 * shop did not tell (`product_terms_unknown`), a line without a weight (`calcurates_weight_missing`). While the city or address line 1 is
 * missing the request is marked as an estimate.
 *
 * An option's `net` is in the currency Calcurates gave (`currency`): this provider holds no exchange rate, the shipping step converts. The
 * tax of a rate is not added: the account is set to prices without tax. `dutiesIncluded` is always false: a text such as "(VAT & Duty paid)"
 * says how the parcel travels, and the shop charges duty apart from the postage.
 *
 * NAMES are asked for in English only; the shop shows them translated.
 *
 * One provider instance serves one run: a request already answered in it is not sent again.
 */

import { createHash } from 'node:crypto'

import { fetchCalcuratesRates, type CalcuratesRatesResult } from '@/lib/connectors/calcurates/rates-client'
import { atMost } from '@/lib/connectors/deadline'
import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { ProviderResult } from '../quote/types'
import type { ShippingOption, ShippingProvider, ShippingRequest } from './types'

export const SHIPPING_TIMEOUT_SETTING = 'cart_shipping_timeout_ms'
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 60_000
const STORE_LIMIT_MS = 1000 // the read of the stored time limit: one that hangs is the default, as in the duty provider

type Line = ShippingRequest['lines'][number]

const number = (value: string | null): number | undefined => (value !== null && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : undefined)

/**
 * The product attributes sent: those the shop's Calcurates rules read, no others. A value of undefined leaves the attribute out. A rule that
 * comes to read another attribute needs it added here.
 *
 * `is_featured` must be present: the two catch-all packing rules match it true and false and use the same boxes, so a product without it
 * would match neither. `virtual` is always false: a virtual line is
 * never sent (buildShippingRequest leaves it out). `downloadable`: the engine cannot tell it, and the shop's plugin leaves such lines out of the
 * request (RatesRequestBodyBuilder.php). The shop has no downloadable product (live count 0), so there is no field for it.
 */
export const CALCURATES_ATTRIBUTES: ReadonlyArray<readonly [string, (line: Line) => unknown]> = [
  ['sku', (line) => line.sku],
  ['length', (line) => number(line.lengthCm)],
  ['width', (line) => number(line.widthCm)],
  ['height', (line) => number(line.heightCm)],
  ['categories', (line) => line.categoryIds.filter((id) => /^\d+$/.test(id)).map(Number)],
  ['shipping_class', (line) => line.shippingClass ?? undefined],
  ['is_backorder', (line) => line.backorder],
  ['is_featured', () => false],
  ['virtual', () => false],
  ['downloadable', () => false],
]

const filled = (value: string | null | undefined): boolean => Boolean(value?.trim())

export function buildCalcuratesBody(req: ShippingRequest): { ok: true; body: unknown } | { ok: false; code: string } {
  const { shipTo } = req
  if (!filled(shipTo.country) || !filled(shipTo.postcode)) return { ok: false, code: 'calcurates_no_address' }
  if (req.lines.length === 0 || !req.lines.every((line) => Number.isInteger(line.quantity) && line.quantity > 0)) return { ok: false, code: 'calcurates_bad_line' }
  const trimmed = (value: string | null | undefined) => value?.trim() ?? ''
  const products: unknown[] = []
  for (const [index, line] of req.lines.entries()) {
    if (line.originCodes === null) return { ok: false, code: 'product_terms_unknown' }
    const weight = number(line.weightKg)
    if (weight === undefined || weight <= 0) return { ok: false, code: 'calcurates_weight_missing' }
    products.push({
      quoteItemId: index + 1, // the position of the line: Calcurates only hands it back
      sku: line.sku,
      price: toDecimal(line.net).div(line.quantity).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
      quantity: line.quantity,
      weight,
      origins: line.originCodes.length > 0 ? line.originCodes.map((origin) => ({ origin })) : null,
      attributes: Object.fromEntries(CALCURATES_ATTRIBUTES.flatMap(([name, read]) => { const value = read(line); return value === undefined ? [] : [[name, value]] })),
    })
  }
  return {
    ok: true,
    body: {
      promoCode: null, // no rule reads it
      // Whether states are needed is not known: what the address holds is sent. No person's name or telephone number is ever sent.
      shipTo: {
        country: shipTo.country, city: trimmed(shipTo.city), contactName: null, companyName: req.companyName ?? '', contactPhone: '', regionCode: shipTo.state ?? '',
        regionName: null, postalCode: trimmed(shipTo.postcode), addressLine1: trimmed(shipTo.line1), addressLine2: trimmed(shipTo.line2), vatNumber: req.vatNumberForRates || null,
      },
      products,
      customerGroup: 'guest', // no rule reads it
      estimate: ![shipTo.city, shipTo.line1].every(filled),
    },
  }
}

// --- The answer ---

/** The whole answer cannot be used. */
class Unreadable extends Error {
  override readonly name = 'Unreadable'
}

type Obj = Record<string, unknown>
const object = (value: unknown): Obj => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Unreadable()
  return value as Obj
}
const list = (value: unknown): Obj[] => {
  if (!Array.isArray(value)) throw new Unreadable()
  return value.map(object)
}
const idOf = (value: unknown): string => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Unreadable()
  return String(value)
}
/** A list the published format lets be null or absent: read as empty. */
const optionalList = (value: unknown): Obj[] => (value === null || value === undefined ? [] : list(value))
const priority = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** The label the shop's plugin makes: the display name, else the name, and the additional texts bracketed directly behind it. Null without a name. */
function labelOf(rate: Obj): string | null {
  const name = [rate.displayName, rate.name].find((value): value is string => typeof value === 'string' && value !== '')
  if (name === undefined) return null
  // The specification gives a list; one plain text counts as a list of one. Another type is an answer of another shape.
  const given = typeof rate.additionalText === 'string' ? [rate.additionalText] : rate.additionalText
  if (given !== undefined && given !== null && !Array.isArray(given)) throw new Unreadable()
  const text = Array.isArray(given) ? given.filter((value): value is string => typeof value === 'string' && value !== '') : []
  return text.length > 0 ? `${name}(${text.join('\n')})` : name
}

/** The courier key the shop writes on an order: the rate id, and the bracketed text that ends the label with no space before it. */
const courierKey = (id: string, label: string): string => id + (/(?<=\S)\([^()]*\)$/.exec(label)?.[0] ?? '')

type Found = { id: string; label: string | null; rate: unknown; priority: number | null; itemPriority: number | null }

/** Every rate of the answer that succeeded at every level above it, in the eight groups. */
function succeeded(data: unknown): Found[] {
  const groups = object(object(data).shippingOptions)
  const found: Found[] = []
  const add = (id: string, holder: Obj, label: string | null, at: number | null, itemAt: number | null = null) =>
    found.push({ id: `calcurates:${id}`, label, rate: holder.rate, priority: at, itemPriority: itemAt })
  // `success` says at every level whether there is a price. Anything but true or false is an answer of another shape, not a failed rate.
  const good = (rows: Obj[]) => rows.filter((row) => {
    if (typeof row.success !== 'boolean') throw new Unreadable()
    return row.success
  })

  for (const group of ['flatRates', 'freeShipping', 'mergedShippingOptions', 'cheapestMergedShippingOptions']) {
    for (const rate of good(list(groups[group]))) add(idOf(rate.id), rate, labelOf(rate), priority(rate.priority))
  }
  for (const table of good(list(groups.tableRates))) {
    for (const method of good(list(table.methods))) add(`${idOf(table.id)}_${idOf(method.id)}`, method, labelOf(method), priority(table.priority), priority(method.priority))
  }
  for (const pickup of good(list(groups.inStorePickups))) {
    for (const store of good(list(pickup.stores))) add(`${idOf(pickup.id)}_${idOf(store.id)}`, store, labelOf(store), priority(pickup.priority), priority(store.priority))
  }
  /** One option for each rate of a carrier: its services together. */
  const carrierRates = (carrier: Obj, prefix: string, at: number | null) => {
    for (const rate of good(optionalList(carrier.rates))) {
      const services = list(rate.services)
      const names = services.map(labelOf)
      const carrierName = labelOf(carrier)
      const label = services.length === 0 || carrierName === null || names.includes(null) ? null : `${carrierName}. ${[...new Set(names)].join(', ')}`
      const own = services.map((service) => priority(service.priority)).filter((value) => value !== null)
      add(`${prefix}${idOf(carrier.id)}_${services.map((service) => idOf(service.id)).join('_')}`, rate, label, at, own.length > 0 ? own.reduce((a, b) => a + b, 0) : null)
    }
  }
  for (const carrier of good(list(groups.carriers))) carrierRates(carrier, '', priority(carrier.priority))
  for (const shopping of good(list(groups.rateShopping))) {
    for (const carrier of good(optionalList(shopping.carriers))) carrierRates(carrier, `${idOf(shopping.id)}_`, priority(shopping.priority))
  }
  return found
}

const MAX_COST = 1_000_000_000 // 10 digits before the point

/** Cost as money and its currency, or null where the rate has no usable price. The number is rounded as written, half up. */
function priceOf(rate: unknown): { net: string; currency: string } | null {
  if (rate === null || typeof rate !== 'object') return null
  const { cost, currency } = rate as Obj
  // A cost of more than 9 digits is no price, and neither is a positive one that would round to free.
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0 || cost >= MAX_COST) return null
  if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) return null
  const net = toDecimal(cost).toFixed(2, Prisma.Decimal.ROUND_HALF_UP)
  return cost > 0 && net === '0.00' ? null : { net, currency: currency.toUpperCase() }
}

/** No priority comes last; otherwise the smaller first. */
const byPriority = (a: number | null, b: number | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b)

/** The options of an answer in the shop's order, or null where it cannot be used. A rate without a usable price or name is left out. */
export function parseCalcuratesOptions(data: unknown): ShippingOption[] | null {
  let found: Found[]
  try {
    found = succeeded(data)
  } catch (error) {
    if (error instanceof Unreadable) return null
    throw error
  }
  if (new Set(found.map((rate) => rate.id)).size !== found.length) return null
  const usable = found.flatMap((rate) => {
    const price = priceOf(rate.rate)
    return price && rate.label !== null ? [{ ...rate, label: rate.label, ...price }] : []
  })
  if (usable.length === 0 && found.length > 0) return null
  usable.sort((a, b) =>
    byPriority(a.priority, b.priority) || byPriority(a.itemPriority, b.itemPriority) || toDecimal(a.net).cmp(toDecimal(b.net)) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
  return usable.map(({ id, label, net, currency }) => ({ id, label, courierKey: courierKey(id, label), net, dutiesIncluded: false, source: 'provider' as const, currency }))
}

// --- The provider ---

type Rates = (body: unknown, options: { timeoutMs: number; useDailyBudget: boolean }) => Promise<CalcuratesRatesResult>

async function storedTimeoutMs(): Promise<number> {
  const { getSettingValue } = await import('@/lib/settings-store')
  const value = (await getSettingValue(SHIPPING_TIMEOUT_SETTING)) ?? ''
  const ms = /^\d{1,9}$/.test(value) ? Number(value) : 0
  return ms > 0 && ms <= MAX_TIMEOUT_MS ? ms : DEFAULT_TIMEOUT_MS
}

const failed = (reason: 'timeout' | 'error' | 'unconfigured', code: string) => ({ ok: false as const, reason, code })

/** `useDailyBudget`: true for the comparison run and staff test quotes, false for live checkout. */
export function calcuratesShippingProvider(
  options: { useDailyBudget: boolean },
  deps: { rates?: Rates; timeoutMs?: () => Promise<number>; storeLimitMs?: number } = {},
): ShippingProvider {
  const answered = new Map<string, Promise<ProviderResult<ShippingOption[]>>>()

  async function ask(body: unknown): Promise<ProviderResult<ShippingOption[]>> {
    const timeoutMs = await atMost((deps.timeoutMs ?? storedTimeoutMs)(), deps.storeLimitMs ?? STORE_LIMIT_MS).catch(() => DEFAULT_TIMEOUT_MS)
    const answer = await (deps.rates ?? fetchCalcuratesRates)(body, { timeoutMs, useDailyBudget: options.useDailyBudget })
    if (!answer.ok) {
      if (answer.code === 'unconfigured' || answer.code === 'timeout') return failed(answer.code, answer.code)
      return failed('error', answer.code === 'unreadable' ? 'calcurates_unreadable' : answer.code)
    }
    const value = parseCalcuratesOptions(answer.data)
    return value ? { ok: true, value } : failed('error', 'calcurates_unreadable')
  }

  return {
    async options(req) {
      const built = buildCalcuratesBody(req)
      if (!built.ok) return failed('error', built.code)
      const hash = createHash('sha256').update(JSON.stringify(built.body)).digest('hex')
      let pending = answered.get(hash)
      if (!pending) {
        pending = ask(built.body)
        answered.set(hash, pending)
        // Only an answer is kept.
        void pending.then((result) => { if (!result.ok) answered.delete(hash) }, () => answered.delete(hash))
      }
      return structuredClone(await pending)
    },
  }
}
