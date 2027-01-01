import { randomUUID } from 'node:crypto'
import { config } from 'dotenv'

import type { CartOwner, CartPatch, CartView } from '@/lib/domain/cart/basket/service'
import type { QuoteDeps } from '@/lib/domain/cart/quote/gather-facts'
import type { CouponFact, QuoteFacts } from '@/lib/domain/cart/quote/types'
import type { RulesFact } from '@/lib/domain/cart/rules/types'

/**
 * A SHOP FOR THE CHECKOUT TESTS against a real database: baskets made through the service, products, warehouses with stock, and providers that are
 * stand-ins (nothing is asked outside). Every row made here is its own and is removed by `cleanUp`.
 */

export type DepsOptions = {
  /** Price of the one shipping option 'A'; `false`: the provider fails. */
  shippingNet?: string | false
  coupons?: CouponFact[]
  balances?: { index: number; balance: string; currency: string }[]
  rules?: RulesFact
  virtual?: string[]
  overrides?: Partial<QuoteFacts>
  businessId?: Parameters<typeof import('@/lib/domain/cart/providers/test-providers').fixedBusinessId>[0]
  /** Runs each time the shipping provider is asked, so: while a start is pricing. */
  whilePricing?: () => Promise<void>
}

/** A coupon fact with no restriction. */
export function couponFact(index: number, kind: 'percent' | 'fixed_cart' | 'store_credit', amount: string, over: Partial<Extract<CouponFact, { state: 'found' }>> = {}): CouponFact {
  return {
    index, state: 'found', kind, amount, expiresAt: null, minimumSpend: null, maximumSpend: null, productIds: [], excludedProductIds: [], categoryIds: [],
    excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false, origin: 'ordinary', perCurrency: {}, usageLimitReached: false,
    emailRestricted: false, modifiedAt: null, ...over,
  }
}

export async function checkoutShop() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const { db } = await import('@/lib/db')
  const service = await import('@/lib/domain/cart/basket/service')
  const providers = await import('@/lib/domain/cart/providers/test-providers')

  const RUN = `CHK-${process.pid}-${randomUUID().slice(0, 8)}`
  const made = { carts: [] as string[], products: [] as string[], warehouses: [] as string[], rates: [] as string[], currencies: [] as string[] }

  if (!(await db.currency.findUnique({ where: { code: 'GBP' } }))) {
    await db.currency.create({ data: { code: 'GBP', name: 'GBP', symbol: 'GBP' } })
    made.currencies.push('GBP')
  }
  // One rate of 20% for every destination a test ships to.
  for (const countryCode of ['gb', 'de', 'no']) {
    made.rates.push((await db.taxRate.create({ data: { name: `${RUN} ${countryCode}`, rate: '0.2000', countryCode, taxCategory: 'STANDARD', usedFor: 'BOTH' } })).id)
  }

  const product = async (suffix: string, data: object = {}) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', salesPriceBase: '10.0000', ...data }, select: { id: true } })
    made.products.push(row.id)
    return row.id
  }
  const kit = async (suffix: string, components: [string, string][], data: object = {}) => {
    const id = await product(suffix, { type: 'KIT', ...data })
    await db.productComponent.createMany({ data: components.map(([componentId, qty], sortOrder) => ({ productId: id, componentId, qty, sortOrder })) })
    return id
  }
  const warehouse = async (data: object = {}) => {
    const code = `${RUN}-W${made.warehouses.length}`
    const row = await db.warehouse.create({ data: { code, name: code, syncToStore: true, ...data }, select: { id: true } })
    made.warehouses.push(row.id)
    return row.id
  }
  let store: string | null = null
  /** Stock of a product in one warehouse; without one, in the shop's own warehouse of this run. */
  const stock = async (productId: string, quantity: string | number, reservedQty: string | number = 0, warehouseId?: string) => {
    const at = warehouseId ?? (store ??= await warehouse())
    await db.stockLevel.upsert({
      where: { productId_warehouseId: { productId, warehouseId: at } },
      create: { productId, warehouseId: at, quantity, reservedQty },
      update: { quantity, reservedQty },
    })
  }

  function deps(options: DepsOptions = {}): QuoteDeps {
    const terms = (productId: string) => ({ categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: options.virtual?.includes(productId) ?? false })
    const shipping = options.shippingNet === false
      ? providers.failingShipping('error')
      : providers.fixedShipping([{ id: 'A', label: 'Tracked', courierKey: null, net: options.shippingNet ?? '3.95', dutiesIncluded: false, source: 'provider' as const }])
    return {
      db,
      shipping: options.whilePricing
        ? { options: async (request) => { await options.whilePricing!(); return shipping.options(request) } }
        : shipping,
      duty: providers.fixedDuty({ state: 'usable', duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }),
      balances: providers.fixedBalances(options.balances ?? []),
      businessIds: providers.fixedBusinessId(options.businessId ?? { state: 'invalid' }),
      catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map(made.products.map((id) => [id, terms(id)])) } }),
      rules: async () => options.rules ?? { ok: true as const, rules: [] },
      coupons: async () => options.coupons ?? [],
      roles: async () => [],
      overrides: options.overrides,
    }
  }

  const CONTACT = { name: 'Ada Lovelace', email: 'ada@example.test', phone: null }

  /** A guest basket that quotes complete: GB, option 'A' chosen, with a contact. `patch` replaces any of it. */
  async function basket(lines: { productId: string; quantity: number }[], patch: CartPatch = {}) {
    const created = await service.createCart({ owner: { kind: 'guest' }, currency: 'GBP' })
    if (!created.ok) throw new Error(JSON.stringify(created))
    const { cart, guestToken } = created.value
    made.carts.push(cart.id)
    const owner: CartOwner = { kind: 'guest', token: guestToken! }
    const filled = await service.replaceCartLines(cart.id, owner, 1, lines)
    if (!filled.ok) throw new Error(JSON.stringify(filled))
    const set = await service.updateCart(cart.id, owner, 2, { shipTo: { country: 'GB', line1: '1 Test Street', city: 'Cambridge', postcode: 'CB1 1AA' }, shippingOptionId: 'A', contact: CONTACT, ...patch })
    if (!set.ok) throw new Error(JSON.stringify(set))
    return { id: cart.id, owner, view: set.value as CartView }
  }

  const checkouts = (cartId: string) => db.cartCheckout.findMany({ where: { cartId }, include: { holds: { orderBy: { productId: 'asc' } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  const rowCounts = async () => [await db.cartCheckout.count({ where: { cartId: { in: made.carts } } }), await db.cartStockHold.count({ where: { productId: { in: made.products } } })]

  async function cleanUp() {
    await db.cartCheckout.deleteMany({ where: { cartId: { in: made.carts } } })
    await db.cart.deleteMany({ where: { id: { in: made.carts } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: { in: made.warehouses } } })
    await db.warehouse.deleteMany({ where: { id: { in: made.warehouses } } })
    await db.productComponent.deleteMany({ where: { productId: { in: made.products } } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.taxRate.deleteMany({ where: { id: { in: made.rates } } })
    await db.currency.deleteMany({ where: { code: { in: made.currencies } } })
  }

  return { RUN, db, service, providers, made, product, kit, warehouse, stock, deps, basket, checkouts, rowCounts, cleanUp, CONTACT }
}
