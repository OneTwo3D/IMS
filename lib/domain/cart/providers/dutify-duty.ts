/**
 * DUTY FROM DUTIFY, asked as the shop's duty plugin asks (wclc 1.1.9, class-wclc-duty-request.php `payload()` and `canonical()`), and the answer
 * read more strictly than its client reads it.
 *
 * SENT, all under `data`: the two countries and the state, the currency, transport mode and import type, the shipping price (left out when 0) and
 * one entry per line with its origin, unit price, quantity, title, HS code, weight and the line key. No order number, name, street, postcode or
 * city. No Dutify classification id: the IMS stores none. The shop sends one where a product has it, so for such a product the two can differ.
 *
 * READ: the answer counts only with all five totals present, each an amount of 0 or more, in the currency asked. A missing or odd value is never
 * read as 0. The combined totals are not read. All five 0 is an answer of its own (`none`).
 *
 * PAID ONCE A DAY: an answer is kept for 24 hours under a key of what can change it, as the plugin's (`consignmentKey`), in this instance and in
 * the settings table. Two equal requests made at the same moment can both go out; that is accepted. AN INSTANCE LIVES FOR ONE QUOTE OR ONE RUN:
 * what it remembers never expires, so it must not be kept for the life of a process.
 *
 * Our own stored reads and writes are waited for 1 second each: a read that hangs is a miss (the default, for the timeout setting), and a write
 * that hangs does not hold an answer that is paid for.
 */

import { createHash } from 'node:crypto'

import { CART_ROWS, pruneCartRows } from '@/lib/connectors/daily-call-counter'
import { atMost } from '@/lib/connectors/deadline'
import { fetchDutifyQuote, type DutifyDeps, type DutifyResult } from '@/lib/connectors/dutify/landed-cost-client'
import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { toMoney } from '../quote/money'
import type { Money, ProviderResult } from '../quote/types'
import type { GuardedSend } from './provider-guard'
import type { DutyProvider, DutyQuote, DutyRequest } from './types'

export const DUTY_TIMEOUT_SETTING = 'cart_duty_timeout_ms'
const DEFAULT_TIMEOUT_MS = 8000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 30_000
const KEPT_MS = 86_400_000
const STORE_LIMIT_MS = 1000
/** Changed whenever the key or the stored answer changes meaning, so that older answers are asked again. */
const KEY_VERSION = 1
const DESCRIPTION = 'IMS cart engine'

type Line = DutyRequest['lines'][number]
export type DutyCache = { read: (hash: string, now: Date) => Promise<DutyQuote | null>; write: (hash: string, quote: DutyQuote, now: Date) => Promise<void> }
export type DutifyProviderDeps = {
  quote?: (payload: unknown, options: { timeoutMs: number; useDailyBudget: boolean }, deps?: DutifyDeps) => Promise<DutifyResult>
  cache?: DutyCache
  timeoutMs?: () => Promise<number>
  now?: () => Date
  storeLimitMs?: number
  /** Shares and guards the call (the shop's baskets). The store is then looked at again inside it, as an equal request may just have paid. */
  share?: GuardedSend
}

const number = (value: string): number => toDecimal(value).toNumber()
const shipping = (req: DutyRequest) => toDecimal(req.shippingNet).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)

export function buildDutifyPayload(req: DutyRequest): unknown {
  const lines = req.lines.map((line) => ({
    origin_country_code: line.originCountry,
    certificate_of_origin: req.preferentialRates,
    unit_price: number(line.unitPrice),
    quantity: line.quantity,
    product_title: sentTitle(line),
    external_id: line.key,
    ...(line.hsCode !== null && { product_classification_hs: line.hsCode }),
    ...(line.hsCode !== null && line.hsCountry !== null && { product_classification_hs_country_code: line.hsCountry }),
    // `weightKg` is the whole line's already.
    ...(line.weightKg !== null && { measurements: [{ unit_name: 'kg', value: number(line.weightKg) }] }),
  }))
  return {
    data: {
      export_country_code: req.exportCountry,
      import_country_code: req.importCountry,
      import_state_code: req.importState ?? '',
      input_currency_code: req.currency,
      description: DESCRIPTION,
      mode_of_transport: req.transportMode,
      import_type: req.importType,
      line_items: lines,
      ...(shipping(req).gt(0) && { shipping_cost: shipping(req).toNumber() }),
    },
  }
}

const fourPlaces = (value: string) => toDecimal(value).toFixed(4)

/** Never without a title: a line with no HS code is classified from it. */
const sentTitle = (line: Line) => line.title.trim() || `Product ${line.key}`

/** What a line is to the answer: not its key, and its title, as sent, only where there is no HS code to classify by. */
const lineKey = (line: Line) => JSON.stringify([
  line.hsCode, line.hsCountry, line.originCountry, fourPlaces(line.unitPrice), line.quantity, line.weightKg === null ? '' : fourPlaces(line.weightKg),
  line.hsCode === null ? sentTitle(line).replace(/\s+/g, ' ').toLowerCase() : '',
])

/**
 * The key of a consignment: everything that can change the answer, lines in any order. The shipping price is left out for the United States, where
 * duty is on the value of the goods alone and no total depends on it (fixtures us-fob and us-fob-higher-freight).
 */
export function consignmentKey(req: DutyRequest): string {
  const freight = req.importCountry === 'US' ? '' : shipping(req).toFixed(2)
  const parts = [
    KEY_VERSION, req.exportCountry, req.importCountry, req.importState ?? '', req.currency, freight, req.transportMode, req.importType,
    req.preferentialRates, req.lines.map(lineKey).sort(),
  ]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// --- The answer ---

const TOTALS = {
  duty: 'duty_total', salesTax: 'sales_tax_total', additional: 'additional_tax_and_charges_total', excise: 'excise_total', handling: 'handling_fee_total',
} as const
const AMOUNTS = Object.keys(TOTALS) as (keyof typeof TOTALS)[]
const UNION_FEE = /union handling fee|\(UHF\)/i

/** An amount as Dutify writes one: digits with an optional fraction, or a number of 0 or more. Else null. */
function amountOf(value: unknown) {
  if (typeof value === 'string') return /^\d+(\.\d+)?$/.test(value) ? toDecimal(value) : null
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? toDecimal(value) : null
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * The Union handling fee among the additional charges, or null where they are not fully itemised: then none of them can be told to be it, or not
 * to be it.
 */
function unionHandlingOf(additional: ReturnType<typeof toDecimal>, included: unknown[]): Money | null {
  if (additional.isZero()) return '0.00'
  let listed = toDecimal(0)
  let union = toDecimal(0)
  let items = 0
  for (const item of included) {
    if (!isObject(item) || item.type !== 'additional_tax_and_charge') continue
    const attributes = isObject(item.attributes) ? item.attributes : {}
    const name = typeof attributes.name === 'string' ? attributes.name.trim() : ''
    const amount = amountOf(attributes.total_value)
    if (!name || !amount) return null
    items += 1
    listed = listed.add(amount)
    if (UNION_FEE.test(name)) union = union.add(amount)
  }
  return items > 0 && listed.sub(additional).abs().lte('0.01') ? toMoney(union) : null
}

function readAnswer(attributes: Record<string, unknown>, included: unknown[], asked: string): DutyQuote | null {
  const currency = typeof attributes.currency_code === 'string' ? attributes.currency_code.trim().toUpperCase() : ''
  const totals = AMOUNTS.map((key) => amountOf(attributes[TOTALS[key]]))
  if (currency !== asked || totals.some((total) => total === null)) return null
  const [duty, salesTax, additional, excise, handling] = totals.map((total) => toMoney(total!)) as [Money, Money, Money, Money, Money]
  return {
    state: totals.every((total) => total!.isZero()) ? 'none' : 'usable',
    duty, salesTax, additional, excise, handling, currency,
    unionHandling: unionHandlingOf(totals[2]!, included),
  }
}

// --- The stored answers ---

const isMoney = (value: unknown) => typeof value === 'string' && /^\d+\.\d{2}$/.test(value)

/** A stored answer is checked like a fresh one: a row that does not hold one is no answer. */
function storedAnswer(text: string, now: Date): DutyQuote | null {
  try {
    const { at, quote } = JSON.parse(text) as { at: string; quote: DutyQuote }
    const age = now.getTime() - Date.parse(at)
    const usable = age >= 0 && age < KEPT_MS && (quote.state === 'usable' || quote.state === 'none') && AMOUNTS.every((key) => isMoney(quote[key])) &&
      /^[A-Z]{3}$/.test(quote.currency) && (quote.unionHandling === null || isMoney(quote.unionHandling))
    return usable ? quote : null
  } catch {
    return null
  }
}

/** A kept answer is judged like a fresh one: in the currency asked, and one that priced nothing holds no amount. */
const fits = (quote: DutyQuote, asked: string) => quote.currency === asked &&
  (quote.state !== 'none' || [...AMOUNTS.map((key) => quote[key]), quote.unionHandling ?? '0'].every((amount) => toDecimal(amount).isZero()))

export const storedDutyCache: DutyCache = {
  async read(hash, now) {
    const { db } = await import('@/lib/db')
    const row = await db.setting.findUnique({ where: { key: `${CART_ROWS.dutyCache}${hash}` } })
    return row ? storedAnswer(row.value, now) : null
  },
  async write(hash, quote, now) {
    const { db } = await import('@/lib/db')
    const key = `${CART_ROWS.dutyCache}${hash}`
    const value = JSON.stringify({ at: now.toISOString(), quote })
    await db.$transaction(async (tx) => {
      await tx.setting.upsert({ where: { key }, create: { key, value, updatedAt: now }, update: { value, updatedAt: now } })
      await pruneCartRows(tx, now)
    })
  },
}

// --- The provider ---

async function storedTimeoutMs(): Promise<number> {
  const { getSettingValue } = await import('@/lib/settings-store')
  const value = (await getSettingValue(DUTY_TIMEOUT_SETTING)) ?? ''
  const ms = /^\d{1,9}$/.test(value) ? Number(value) : 0
  return ms >= MIN_TIMEOUT_MS && ms <= MAX_TIMEOUT_MS ? ms : DEFAULT_TIMEOUT_MS
}

const failed = (code: string) => {
  const reason: 'timeout' | 'error' | 'unconfigured' = code === 'unconfigured' || code === 'timeout' ? code : 'error'
  return { ok: false as const, reason, code }
}

/** `useDailyBudget`: true for the comparison run and staff test quotes, false for live checkout. */
export function dutifyDutyProvider(options: { useDailyBudget: boolean }, deps: DutifyProviderDeps = {}): DutyProvider {
  const answered = new Map<string, Promise<ProviderResult<DutyQuote>>>()
  const cache = () => deps.cache ?? storedDutyCache
  const bounded = <T>(work: Promise<T>) => atMost(work, deps.storeLimitMs ?? STORE_LIMIT_MS)

  async function ask(req: DutyRequest, hash: string): Promise<ProviderResult<DutyQuote>> {
    // Read before the store, so that no wait lies between a miss there and the call.
    const timeoutMs = await bounded((deps.timeoutMs ?? storedTimeoutMs)()).catch(() => DEFAULT_TIMEOUT_MS)
    const clock = deps.now ?? (() => new Date())
    const now = clock()
    // Each look takes its own now: a row stored a moment after this quote began must not read as from the future.
    const stored = async () => {
      const kept = await bounded(cache().read(hash, clock())).catch(() => null)
      return kept && fits(kept, req.currency) ? { ok: true as const, kept } : null
    }
    const before = await stored()
    if (before) return { ok: true, value: before.kept }
    // Before anything is sent: a payload that cannot be built says nothing of the service.
    let payload: unknown
    try {
      payload = buildDutifyPayload(req)
    } catch {
      return failed('dutify_bad_request')
    }
    let answer: DutifyResult | { ok: true; kept: DutyQuote }
    try {
      const call = async (): Promise<DutifyResult | { ok: true; kept: DutyQuote }> =>
        (deps.quote ?? fetchDutifyQuote)(payload, { timeoutMs, useDailyBudget: options.useDailyBudget })
      answer = await (deps.share ? deps.share(call, stored) : call())
    } catch {
      return failed('dutify_network')
    }
    if (!answer.ok) return failed(answer.code)
    if ('kept' in answer) return { ok: true, value: answer.kept }
    const value = readAnswer(answer.attributes, answer.included, req.currency)
    if (!value) return failed('dutify_unreadable')
    await bounded(cache().write(hash, value, now)).catch(() => console.warn('[dutify] cache_write_failed'))
    return { ok: true, value }
  }

  return {
    async quote(req) {
      const hash = consignmentKey(req)
      let pending = answered.get(hash)
      if (!pending) {
        pending = ask(req, hash)
        answered.set(hash, pending)
        // Only an answer is kept.
        void pending.then((result) => { if (!result.ok) answered.delete(hash) }, () => answered.delete(hash))
      }
      return structuredClone(await pending)
    },
  }
}
