import { Prisma } from '@/app/generated/prisma/client'
import { resolveFxRatesToBase } from '@/lib/currencies/fx-lookup'
import { db } from '@/lib/db'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { CART_CURRENCY_SURCHARGES_KEY, parseSurcharges } from '../quote/shop-rate'
import { BASE_CURRENCY } from './from-wc-order'
import { regionOf, type Region } from './region'
import type { ComparisonPorts, ComparisonRow, OrderRef } from './run'

/**
 * THE DATABASE SIDE OF THE CART COMPARISON. It writes `cart_comparison_results`, `cart_price_observations` and one setting row, and nothing else.
 * See docs/cart-engine.md.
 */

export const CART_COMPARISON_STARTED_AT_KEY = 'cart_comparison_started_at'
export const CART_COMPARISON_TRADE_ROLES_KEY = 'cart_comparison_trade_roles'

export type ComparisonDbPorts = Pick<ComparisonPorts,
  'startLiveComparison' | 'recordPriceObservations' | 'priceChangedProducts' | 'imsSurcharges' | 'imsFxRate' | 'tradeRoles' | 'pendingOrders' | 'olderOrders' | 'save'>

// An order a shop delivery updates: a hand-linked one is handled outside the import, and its IMS record is not the shop's order.
const LINKED = { connector: 'woocommerce', handLinked: false } as const

const ORDER_FIELDS = { id: true, externalCreatedAt: true, shoppingLinks: { where: LINKED, select: { externalOrderId: true } } } satisfies Prisma.SalesOrderSelect

type OrderRecord = Prisma.SalesOrderGetPayload<{ select: typeof ORDER_FIELDS }>

// Both filters below require a link and a creation date.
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

    priceChangedProducts: async (productIds, since) => {
      if (productIds.length === 0) return []
      const rows = await client.cartPriceObservation.findMany({
        where: { productId: { in: productIds } }, select: { productId: true, firstSeenAt: true }, orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }],
      })
      const seen = new Set<string>()
      const changed = new Set<string>()
      for (const { productId, firstSeenAt } of rows) {
        // A product's first row is where the observation started, not a change.
        if (seen.has(productId) && firstSeenAt > since) changed.add(productId)
        seen.add(productId)
      }
      return [...changed]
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
      const started = new Date((await settingValue(client, CART_COMPARISON_STARTED_AT_KEY)) ?? '')
      if (Number.isNaN(started.getTime())) return []
      const orders = await client.salesOrder.findMany({
        where: { externalCreatedAt: { gte: started }, shoppingLinks: { some: LINKED }, cartComparisonResults: { none: { kind: 'LIVE' } } },
        select: ORDER_FIELDS, orderBy: [{ externalCreatedAt: 'asc' }, { id: 'asc' }], take: limit,
      })
      return orders.map(refOf)
    },

    olderOrders: async ({ from, to, regions }, limit) => {
      const orders = await client.salesOrder.findMany({
        where: { externalCreatedAt: { gte: from, lte: to }, shoppingLinks: { some: LINKED } },
        select: { ...ORDER_FIELDS, shippingAddress: true, billingAddress: true, cartComparisonResults: { where: { kind: 'REPLAY' }, select: { id: true } } },
        orderBy: [{ externalCreatedAt: 'asc' }, { id: 'asc' }],
      })
      const within = orders.filter((order) => mayBeIn(regions, order.shippingAddress, order.billingAddress))
      const replayed = (order: (typeof within)[number]) => order.cartComparisonResults.length > 0
      return [...within.filter((order) => !replayed(order)), ...within.filter(replayed)].slice(0, limit).map(refOf)
    },

    save: async (row) => {
      const data = rowData(row)
      if (row.kind === 'LIVE') {
        await client.cartComparisonResult.createMany({ data: [data], skipDuplicates: true })
        return
      }
      await client.cartComparisonResult.upsert({ where: { salesOrderId_kind: { salesOrderId: row.salesOrderId, kind: row.kind } }, create: data, update: data })
    },
  }
}
