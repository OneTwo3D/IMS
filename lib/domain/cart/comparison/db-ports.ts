import { Prisma } from '@/app/generated/prisma/client'
import { resolveFxRatesToBase } from '@/lib/currencies/fx-lookup'
import { db } from '@/lib/db'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { CART_CURRENCY_SURCHARGES_KEY, parseSurcharges } from '../quote/shop-rate'
import { BASE_CURRENCY } from './from-wc-order'
import { GIVEN_UP_ERROR, GIVEN_UP_PREFIX, JUDGED_STATUSES, type Pending } from './gate'
import { regionOf, type Region } from './region'
import type { CannotCompare, ComparisonPorts, ComparisonRow, OrderRef, PriceInForce } from './run'

/**
 * THE DATABASE SIDE OF THE CART COMPARISON. It writes `cart_comparison_results`, `cart_price_observations` and one setting row, and nothing else.
 * See docs/cart-engine.md.
 */

export const CART_COMPARISON_STARTED_AT_KEY = 'cart_comparison_started_at'
export const CART_COMPARISON_TRADE_ROLES_KEY = 'cart_comparison_trade_roles'

export type ComparisonDbPorts = Pick<ComparisonPorts,
  'startLiveComparison' | 'recordPriceObservations' | 'pricesInForce' | 'imsSurcharges' | 'imsFxRate' | 'tradeRoles' | 'pendingOrders' | 'olderOrders' | 'givenUpOrders' | 'save'>

// An order a shop delivery updates: a hand-linked one is handled outside the import, and its IMS record is not the shop's order.
const LINKED = { connector: 'woocommerce', handLinked: false } as const

const ORDER_FIELDS = { id: true, externalCreatedAt: true, shoppingLinks: { where: LINKED, select: { externalOrderId: true } } } satisfies Prisma.SalesOrderSelect

type OrderRecord = Prisma.SalesOrderGetPayload<{ select: typeof ORDER_FIELDS }>

// Every list of refs below holds only orders with a link and a creation date.
const refOf = (order: OrderRecord): OrderRef =>
  ({ salesOrderId: order.id, externalOrderId: order.shoppingLinks[0]!.externalOrderId, orderCreatedAt: order.externalCreatedAt!.toISOString() })

const countryOf = (address: Prisma.JsonValue): string | null => {
  const country = address && typeof address === 'object' && !Array.isArray(address) ? address.country : null
  return typeof country === 'string' && country.trim() !== '' ? country.trim().toUpperCase() : null
}

/**
 * Whether the order may be in one of the regions, by what the IMS holds: a narrowing only. The run decides by the shop's order, so an address
 * without a two-letter country is kept.
 */
function mayBeIn(regions: Region[], shipping: Prisma.JsonValue, billing: Prisma.JsonValue): boolean {
  const country = countryOf(shipping) ?? countryOf(billing)
  if (regions.length === 0 || country === null || !/^[A-Z]{2}$/.test(country)) return true
  // Whether an EU order is exempt is known from the shop's order only.
  return (EU27.has(country) ? [false, true] : [false]).some((vatExempt) => regions.includes(regionOf({ shippingCountry: country, vatExempt })))
}

// A date, or an instant with its zone: what `Date` would otherwise make of other text is not what was meant.
// Two runs at once have clocks a moment apart: the one that did not write the start must not find it ahead of itself.
const START_CLOCK_SLACK_MS = 60_000
const STARTED_RE = /^(\d{4}-\d{2}-\d{2})(T([01]\d|2[0-3]):\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/

async function startedAt(client: typeof db): Promise<Date | null> {
  const value = await settingValue(client, CART_COMPARISON_STARTED_AT_KEY)
  const day = value ? STARTED_RE.exec(value)?.[1] : undefined
  // `Date` reads 30 February as 2 March: the day has to come back as it was written.
  const midnight = new Date(day ?? '')
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return null
  const started = new Date(value!)
  return Number.isNaN(started.getTime()) ? null : started
}

/** The LIVE orders still to be compared, since `started`. One rule for the run's queue and for the report's count. */
const pendingWhere = (started: Date) =>
  ({ externalCreatedAt: { gte: started }, shoppingLinks: { some: LINKED }, cartComparisonResults: { none: { kind: 'LIVE' } } }) satisfies Prisma.SalesOrderWhereInput

/** The linked orders without a creation date and without a LIVE row: no run can take them. */
const undatedWhere = { externalCreatedAt: null, shoppingLinks: { some: LINKED }, cartComparisonResults: { none: { kind: 'LIVE' } } } satisfies Prisma.SalesOrderWhereInput

export const undatedOrderCount = (client: typeof db) => client.salesOrder.count({ where: undatedWhere })

/**
 * Every order not yet compared LIVE, for the report: by its creation date since the start, and with a null date those without one that the IMS
 * took in since the start. `not_started` before the comparison has a start; null where a start is stated and cannot be read, or lies ahead:
 * what is pending is then not known.
 */
export async function pendingOrderDates(client: typeof db, now: Date): Promise<Pending> {
  if ((await settingValue(client, CART_COMPARISON_STARTED_AT_KEY)) === null) return 'not_started'
  const started = await startedAt(client)
  if (!started || started.getTime() > now.getTime() + START_CLOCK_SLACK_MS) return null
  const dated = await client.salesOrder.findMany({ where: pendingWhere(started), select: { externalCreatedAt: true } })
  const undated = await client.salesOrder.findMany({ where: { ...undatedWhere, createdAt: { gte: started } }, select: { id: true } })
  return [...dated.map((order) => ({ orderCreatedAt: order.externalCreatedAt })), ...undated.map(() => ({ orderCreatedAt: null }))]
}

const settingValue = async (client: typeof db, key: string) => (await client.setting.findUnique({ where: { key } }))?.value ?? null

const rowData = (row: ComparisonRow) => ({
  ...row,
  parts: row.parts as Prisma.InputJsonValue,
  marks: row.marks,
  trace: row.trace === null || row.trace === undefined ? Prisma.DbNull : (row.trace as Prisma.InputJsonValue),
})

export function comparisonDbPorts(client: typeof db = db): ComparisonDbPorts {
  return {
    startLiveComparison: async (now) => {
      // Of two runs at once, the first insert stands.
      await client.setting.createMany({ data: [{ key: CART_COMPARISON_STARTED_AT_KEY, value: now.toISOString() }], skipDuplicates: true })
      const started = await startedAt(client)
      return started !== null && started.getTime() <= now.getTime() + START_CLOCK_SLACK_MS
    },

    recordPriceObservations: async (now) => {
      await client.$transaction(async (tx) => {
        // One run at a time: two would both see the old price and write the change twice.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('cart_price_observations'))`
        await tx.$executeRaw`
          INSERT INTO "cart_price_observations" ("id", "productId", "regularPrice", "salePrice", "firstSeenAt")
          SELECT gen_random_uuid()::text, p."id", p."salesPriceBase", p."salePriceBase", ${now.toISOString()}::timestamp(3)
          FROM "products" p
          LEFT JOIN LATERAL (
            SELECT o."id", o."regularPrice", o."salePrice" FROM "cart_price_observations" o
            WHERE o."productId" = p."id" ORDER BY o."firstSeenAt" DESC, o."id" DESC LIMIT 1
          ) latest ON TRUE
          WHERE latest."id" IS NULL
            OR latest."regularPrice" IS DISTINCT FROM p."salesPriceBase"
            OR latest."salePrice" IS DISTINCT FROM p."salePriceBase"`
      })
    },

    pricesInForce: async (productIds, at) => {
      const found = new Map<string, PriceInForce>()
      if (productIds.length === 0) return found
      const rows = await client.cartPriceObservation.findMany({
        where: { productId: { in: productIds } }, select: { productId: true, regularPrice: true, salePrice: true, firstSeenAt: true },
        orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }],
      })
      for (const { productId, regularPrice, salePrice, firstSeenAt } of rows) {
        const inForce = found.get(productId)
        if (firstSeenAt <= at) found.set(productId, { regularPrice: regularPrice?.toFixed() ?? null, salePrice: salePrice?.toFixed() ?? null, changedSince: false })
        else if (inForce) inForce.changedSince = true
      }
      return found
    },

    imsSurcharges: async () => {
      const parsed = parseSurcharges(await settingValue(client, CART_CURRENCY_SURCHARGES_KEY), BASE_CURRENCY)
      return parsed.ok ? parsed.byCurrency : null
    },

    imsFxRate: async (currency, at) => {
      const outcome = (await resolveFxRatesToBase(client, { currencies: [currency], asOf: at, baseCurrency: BASE_CURRENCY })).get(currency)
      return outcome?.ok ? outcome.rate.toFixed(8) : null
    },

    tradeRoles: async () => ((await settingValue(client, CART_COMPARISON_TRADE_ROLES_KEY)) ?? '').split(',').map((role) => role.trim()).filter(Boolean),

    pendingOrders: async (limit) => {
      const started = await startedAt(client)
      if (!started) return []
      const orders = await client.salesOrder.findMany({
        where: pendingWhere(started),
        select: ORDER_FIELDS, orderBy: [{ externalCreatedAt: 'asc' }, { id: 'asc' }], take: limit,
      })
      return orders.map(refOf)
    },

    olderOrders: async ({ from, to, regions }, limit, tried) => {
      const orders = await client.salesOrder.findMany({
        where: { externalCreatedAt: { gte: from, lte: to }, shoppingLinks: { some: LINKED }, id: { notIn: tried } },
        select: { ...ORDER_FIELDS, shippingAddress: true, billingAddress: true, cartComparisonResults: { where: { kind: 'REPLAY' }, select: { comparedAt: true } } },
        orderBy: [{ externalCreatedAt: 'asc' }, { id: 'asc' }],
      })
      const within = orders.filter((order) => mayBeIn(regions, order.shippingAddress, order.billingAddress))
      // Never replayed first (0), then the longest ago; the sort keeps the order of creation among equals.
      const comparedAt = (order: (typeof within)[number]) => order.cartComparisonResults[0]?.comparedAt.getTime() ?? 0
      return within.sort((a, b) => comparedAt(a) - comparedAt(b)).slice(0, limit)
        .map((order) => ({ ...refOf(order), replayed: order.cartComparisonResults.length > 0 }))
    },

    givenUpOrders: async (ids) => {
      const givenUp = await client.salesOrder.findMany({
        where: {
          OR: [{ id: { in: ids } }, { orderNumber: { in: ids } }],
          cartComparisonResults: { some: { kind: 'LIVE', status: 'SKIPPED', skipReason: GIVEN_UP_ERROR } },
        },
        select: { ...ORDER_FIELDS, orderNumber: true }, orderBy: [{ externalCreatedAt: 'asc' }, { id: 'asc' }],
      })
      const lacks = (order: (typeof givenUp)[number]): CannotCompare['missing'] =>
        [...(order.shoppingLinks.length === 0 ? ['shop_link' as const] : []), ...(order.externalCreatedAt === null ? ['creation_date' as const] : [])]
      // An order number is not unique: every order it names is answered for.
      const named = ids.map((id) => ({ id, orders: givenUp.filter((order) => order.id === id || order.orderNumber === id) }))
      // Where a number names several orders, one that cannot be judged is named by its own id: the number is not said of it, since another may be judged.
      const numbers = givenUp.flatMap((order) => (lacks(order).length > 0 && order.orderNumber !== null ? [order.orderNumber] : []))
      const ofNumbers = await client.salesOrder.findMany({ where: { orderNumber: { in: numbers } }, select: { orderNumber: true } })
      const shared = new Set(ofNumbers.map((row) => row.orderNumber).filter((number, index, all) => all.indexOf(number) !== index))
      const cannotCompare = new Map<string, CannotCompare>()
      for (const { id, orders } of named) {
        for (const order of orders.filter((found) => lacks(found).length > 0)) {
          cannotCompare.set(order.id, { id: shared.has(order.orderNumber) ? order.id : id, missing: lacks(order) })
        }
      }
      return {
        refs: givenUp.filter((order) => lacks(order).length === 0).map(refOf),
        notGivenUp: named.flatMap(({ id, orders }) => (orders.length > 0 ? [] : [id])),
        cannotCompare: [...cannotCompare.values()],
      }
    },

    save: async (row) => {
      const data = rowData(row)
      if (row.kind === 'LIVE') {
        const inserted = await client.cartComparisonResult.createMany({ data: [data], skipDuplicates: true })
        // A verdict is final. A row given up after an error holds none: what is not itself a give-up takes its place.
        if (inserted.count === 0 && !row.skipReason?.startsWith(GIVEN_UP_PREFIX)) {
          await client.cartComparisonResult.updateMany({ where: { salesOrderId: row.salesOrderId, kind: row.kind, status: 'SKIPPED', skipReason: GIVEN_UP_ERROR }, data })
        }
        return
      }
      const key = { salesOrderId: row.salesOrderId, kind: row.kind }
      if (!JUDGED_STATUSES.includes(row.status)) {
        // A replay that could not compare never replaces a verdict: the stored row stays wholly as it is. Each of the two statements is safe
        // against another run: the insert gives way to any row, and the update takes a skipped one only.
        const inserted = await client.cartComparisonResult.createMany({ data: [data], skipDuplicates: true })
        if (inserted.count === 0) await client.cartComparisonResult.updateMany({ where: { ...key, status: 'SKIPPED' }, data })
        return
      }
      await client.cartComparisonResult.upsert({ where: { salesOrderId_kind: key }, create: data, update: data })
    },
  }
}
