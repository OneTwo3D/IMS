import { fetchWooCustomerRoles, fetchWooDiscountRuleRows, readWooCoupons } from '@/lib/connectors/woocommerce/cart-reference'
import { CALCURATES_KEY_SETTING } from '@/lib/connectors/calcurates/rates-client'
import { DUTIFY_KEY_SETTING } from '@/lib/connectors/dutify/landed-cost-client'
import { db } from '@/lib/db'
import type { RecordedTaxRate } from '@/lib/ops/woo-recording'
import type { WooGetPort } from '@/lib/reconciliation-pack/woo-source'
import { getSettingValue } from '@/lib/settings-store'
import { readShadowWcCredentials } from '@/lib/tax/eu-vat-shadow-http'
import { createStoredWooPort } from '@/lib/tax/vat-difference-run'
import { wooBalanceProvider } from '../providers/woo-balances'
import { wooCatalogueSource, wooTermsOf } from '../providers/woo-catalogue'
import { wooFixedPriceProductsSource, wooMarkupsSource, wooRolesSource, wooRulesSource } from '../providers/woo-reference'
import { readProducts, type QuoteDeps } from '../quote/gather-facts'
import { LiveSettingMissing, liveCouponsSource, liveQuoteDeps, readLiveFeeSettings } from '../quote/live-deps'
import type { ProductFact } from '../quote/types'
import type { WooIdMaps } from '../rules/parse-woo-rules'
import { parseFreeShippingMethods } from '../quote/free-shipping'
import { CART_FREE_SHIPPING_METHODS_KEY } from '../settings'
import { comparisonDbPorts } from './db-ports'
import { couponKeyOf, orderCouponCodes, taxRateOf, type ReplayCatalogue, type ReplayProduct } from './from-wc-order'
import { OurFault, type ComparisonPorts } from './run'
import { shopOrderGet, shopProductGet, type ShopOrderRead, type ShopProductRead } from './shop-reads'

/**
 * THE COMPARISON RUN'S PORTS: the database ports with the connected shop and the providers. Make ONE of these for each run: what is read of the
 * whole shop (catalogue, rules, VAT rates, fixed prices, markups) and each product's prices are read once and remembered in it; a read that
 * failed is not remembered and the next order asks again. Nothing is kept between runs.
 */

/** The shop as the run reads it, GET requests only. */
export type ShopReads = {
  /** The reads of the collections a `WooGetPort` allows: coupons, VAT rates, store credit. */
  openPort: () => WooGetPort
  order: (externalOrderId: string) => Promise<ShopOrderRead>
  product: (productId: number, variationId: number) => Promise<ShopProductRead>
  /** `ours`: the IMS side of the catalogue could not be read, not the shop. */
  catalogue: () => Promise<Awaited<ReturnType<QuoteDeps['catalogue']>> & { ours?: true }>
  ruleRows: () => ReturnType<typeof fetchWooDiscountRuleRows>
  roles: (customerIds: number[]) => ReturnType<typeof fetchWooCustomerRoles>
  fixedPrices: (maps: () => Promise<WooIdMaps>) => Promise<Map<string, string[]>>
  markups: () => Promise<Record<string, string | null>>
}

export type LivePortsDeps = {
  client?: typeof db
  shop?: () => Promise<ShopReads>
  /** Whether a setting or key holds a value. The value is not read further. */
  configured?: (key: string) => Promise<boolean>
  stored?: () => Promise<ReadonlyMap<string, string>>
  liveDeps?: typeof liveQuoteDeps
  /** Asked after a failed read through a port, which does not say why it failed. */
  credentials?: typeof readShadowWcCredentials
}

const WC_KEYS = ['wc_url', 'wc_consumer_key', 'wc_consumer_secret', 'wc_webhook_secret'] as const
const TAX_PAGE_SIZE = 100
const MAX_TAX_PAGES = 50
const TAX_FIELDS = 'id,country,state,rate,name,class,compound,shipping,priority,postcode,city,postcodes,cities'

/**
 * The connected shop. Credentials that are not there or cannot be read are a fault of this system (its database or settings), not of the shop, as
 * a run is not started without them.
 */
export async function connectedShop(credentials: typeof readShadowWcCredentials = readShadowWcCredentials): Promise<ShopReads> {
  const creds = await credentials()
  if (!creds.ok) throw new OurFault()
  return {
    openPort: () => createStoredWooPort(),
    order: (externalOrderId) => shopOrderGet(creds, externalOrderId),
    product: (productId, variationId) => shopProductGet(creds, productId, variationId),
    catalogue: wooCatalogueSource(),
    ruleRows: () => fetchWooDiscountRuleRows(),
    roles: (customerIds) => fetchWooCustomerRoles(customerIds),
    fixedPrices: (maps) => wooFixedPriceProductsSource({}, maps)(),
    markups: wooMarkupsSource(),
  }
}

/** One read shared by all that ask while it is good. One that throws, or whose answer is not `good`, is asked again by the next. */
function shared<T>(read: () => Promise<T>, good: (value: T) => boolean = () => true): () => Promise<T> {
  let held: Promise<T> | undefined
  return () => {
    if (held) return held
    const asked = read()
    held = asked
    const forget = () => { if (held === asked) held = undefined }
    asked.then((value) => { if (!good(value)) forget() }, forget)
    return asked
  }
}

const isOk = (value: { ok: boolean }) => value.ok

/**
 * A port holds its first read of the credentials, a failed one too. After an answer that is not ok the next call gets a new port, so that one
 * failed read does not stand for the rest of the run.
 */
function renewing(open: () => WooGetPort): WooGetPort {
  let held: WooGetPort | undefined
  return {
    get: async (collection, params) => {
      const port = (held ??= open())
      const page = await port.get(collection, params)
      if (!page.ok && held === port) held = undefined
      return page
    },
  }
}

/** A state, postcode or city limit: the engine's rates have no region, so such a rate is left out and counted. */
const limited = (rate: Record<string, unknown>) =>
  [rate.state, rate.postcode, rate.city, rate.postcodes, rate.cities].some((value) => (Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value !== ''))

const RATE_RE = /^\d+(\.\d+)?$/

/** Whether every field a rate is judged by is there and of its kind: a partial row is never read as a 0% rate without a country. */
const usable = (t: Record<string, unknown> | null): t is Record<string, unknown> =>
  t !== null && typeof t === 'object' && Number.isSafeInteger(t.id) && (t.id as number) > 0 && typeof t.rate === 'string' && RATE_RE.test(t.rate)
  && [t.country, t.class, t.name].every((value) => typeof value === 'string') && typeof t.compound === 'boolean' && typeof t.shipping === 'boolean' && Number.isSafeInteger(t.priority)

async function readTaxes(port: WooGetPort): Promise<{ ok: true; rates: RecordedTaxRate[]; limited: number } | { ok: false }> {
  const rates: RecordedTaxRate[] = []
  let left = 0
  for (let page = 1; page <= MAX_TAX_PAGES; page++) {
    const answer = await port.get('taxes', { per_page: String(TAX_PAGE_SIZE), page: String(page), _fields: TAX_FIELDS })
    if (!answer.ok || answer.status !== 200 || !Array.isArray(answer.body)) return { ok: false }
    for (const t of answer.body as (Record<string, unknown> | null)[]) {
      if (t !== null && typeof t === 'object' && limited(t)) left++
      else if (!usable(t)) return { ok: false }
      else rates.push({ id: t.id as number, country: t.country as string, state: '', rate: t.rate as string, name: t.name as string, class: t.class as string, compound: t.compound as boolean, shipping: t.shipping as boolean, priority: t.priority as number })
    }
    if (answer.body.length < TAX_PAGE_SIZE) return { ok: true, rates, limited: left }
  }
  return { ok: false }
}

/** The stored free shipping methods as they are; `undefined` where nothing is stored or it is no list, which the engine judges itself. */
async function storedFreeShipping(client: typeof db): Promise<unknown[] | undefined> {
  const row = await client.setting.findUnique({ where: { key: CART_FREE_SHIPPING_METHODS_KEY } })
  if (!row) return undefined
  try {
    const value: unknown = JSON.parse(row.value)
    return Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The code of a read that could not get the stored connection out of our own database or settings: it never reached the shop. */
const NOT_CONFIGURED = 'not_configured'
const notOurs = (code: string): void => {
  if (code === NOT_CONFIGURED) throw new OurFault()
}
/** As `notOurs`, for the sources that answer by throwing. */
const shopOnly = <T>(read: Promise<T>): Promise<T> => read.catch((error: unknown) => {
  throw error instanceof Error && error.message.endsWith(`_${NOT_CONFIGURED}`) ? new OurFault() : error
})

/** A read of our own database or settings: what it throws is our fault, not the shop's. */
const ours = <T>(read: Promise<T>): Promise<T> => read.catch(() => { throw new OurFault() })

class NotRead extends Error {
  override readonly name = 'NotRead'
  constructor(readonly code: string) {
    super('not_read')
  }
}

export function comparisonLivePorts(deps: LivePortsDeps = {}): ComparisonPorts {
  const client = deps.client ?? db
  const configured = deps.configured ?? (async (key: string) => Boolean(await getSettingValue(key)))
  const shop = shared(async () => {
    const reads = await (deps.shop ?? connectedShop)()
    return { ...reads, port: renewing(reads.openPort) }
  })
  // The port gives no reason for a failure: where the stored connection can no longer be read, the fault is ours and not the shop's.
  const stillConnected = async () => {
    if (!(await (deps.credentials ?? readShadowWcCredentials)()).ok) throw new OurFault()
  }
  const catalogue = shared(async () => (await shop()).catalogue(), isOk)
  const ruleRows = shared(async () => (await shop()).ruleRows(), isOk)
  const taxes = shared(async () => readTaxes((await shop()).port), isOk)
  const fees = shared(() => readLiveFeeSettings(deps.stored))
  const freeShipping = shared(() => storedFreeShipping(client))
  const maps = async () => {
    const read = await catalogue()
    if (!read.ok) {
      if (read.ours) throw new OurFault()
      notOurs(read.code)
      throw new Error(`woo_catalogue_${read.code}`)
    }
    return read.value.maps
  }
  const products = new Map<string, () => Promise<ShopProductRead>>()
  const product = (productId: number, variationId: number) => {
    const key = `${productId}/${variationId}`
    let read = products.get(key)
    if (!read) products.set(key, (read = shared(async () => (await shop()).product(productId, variationId), isOk)))
    return read()
  }

  const catalogueOf: ComparisonPorts['catalogue'] = async (order) => {
    const reads = await shop()
    const [read, rows, rates, fee, free] = await Promise.all([catalogue(), ruleRows(), taxes(), ours(fees()), ours(freeShipping())])
    if (!read.ok && read.ours) throw new OurFault()
    if (!read.ok) {
      notOurs(read.code)
      throw new NotRead(`catalogue_${read.code}`)
    }
    if (!rows.ok) {
      notOurs(rows.code)
      throw new NotRead(`rules_${rows.code}`)
    }
    if (!rates.ok) {
      await stillConnected()
      throw new NotRead('taxes_unreadable')
    }
    const { productIdByExternal, categoryIdByExternal, brandIdByExternal, sellableProductIds } = read.value.maps

    const lines = (order.line_items ?? []).map((line) => ({ productId: Number(line.product_id) || 0, variationId: Number(line.variation_id) || 0 }))
      .filter((line) => line.productId > 0)
    const ids = [...new Set(lines.flatMap((line) => productIdByExternal.get(String(line.variationId || line.productId)) ?? []))]
    const facts = new Map((await ours(readProducts(client, ids))).map((fact) => [fact.productId, fact]))
    // Without its categories a product cannot be judged by rules and coupons: it stays unmapped.
    const withTerms = (fact: ProductFact) => {
      const terms = wooTermsOf(read.value, fact.productId)
      return terms && { ...fact, ...terms, virtual: terms.virtual }
    }

    const held: Record<string, ReplayProduct> = {}
    const virtual: string[] = []
    const gone: string[] = []
    for (const line of lines) {
      const external = String(line.variationId || line.productId)
      const answer = await product(line.productId, line.variationId)
      if (!answer.ok) throw new NotRead(`product_${answer.code}`)
      if (!answer.product) {
        gone.push(external)
        continue
      }
      const id = productIdByExternal.get(external)
      const fact = id === undefined ? undefined : facts.get(id)
      const termed = fact && withTerms(fact)
      if (!termed || held[termed.productId]) continue
      const { regular, sale, saleFrom, saleTo } = answer.product
      const isVirtual = termed.virtual ?? answer.product.virtual
      if (isVirtual) virtual.push(termed.productId)
      held[termed.productId] = { regular, sale, saleFrom, saleTo, fact: { ...termed, virtual: isVirtual } }
    }
    // A rule can name the parent of a variant by its SKU.
    for (const parentId of new Set(Object.values(held).flatMap((entry) => entry.fact.parentProductId ?? []))) {
      const parent = facts.get(parentId)
      const termed = parent && withTerms(parent)
      if (termed && !held[parentId]) held[parentId] = { regular: null, sale: null, saleFrom: null, saleTo: null, fact: termed }
    }

    const ruleList = rows.value as ReplayCatalogue['ruleRows']
    const codes = orderCouponCodes(order, ruleList)
    const found = await readWooCoupons(reads.port, codes)
    if (!found.ok) {
      await stillConnected()
      throw new NotRead('coupons_unreadable')
    }
    const coupons = Object.fromEntries(codes.flatMap((code, i) => (found.value[i] ? [[couponKeyOf(code), found.value[i] as Record<string, unknown>]] : [])))

    let roles: Record<string, string[]> = {}
    const customer = Number(order.customer_id) || 0
    if (customer > 0) {
      const answer = await reads.roles([customer])
      if (!answer.ok) {
        notOurs(answer.code)
        throw new NotRead(`roles_${answer.code}`)
      }
      roles = answer.value
    }

    const value: ReplayCatalogue = {
      productIdByExternal: Object.fromEntries(productIdByExternal), categoryIdByExternal: Object.fromEntries(categoryIdByExternal),
      brandIdByExternal: Object.fromEntries(brandIdByExternal), sellableProductIds: [...sellableProductIds],
      products: held, ruleRows: ruleList, coupons, roles, taxRates: rates.rates.flatMap(taxRateOf),
      settings: { freeShipping: free, dutyConfig: fee.dutyConfig, euFeeConfig: fee.euFeeConfig }, deletedExternalIds: gone, virtualProductIds: virtual,
    }
    return { ok: true, value, limitedTaxRates: rates.limited }
  }

  const liveDeps = shared(async () => {
    const { port } = await shop()
    const coupons = liveCouponsSource(port, maps)
    const credit = wooBalanceProvider(port)
    // The balance provider answers instead of throwing, so a connection that can no longer be read is asked for after a not-ok answer.
    const balances: typeof credit = {
      balances: async (codes, currency) => {
        const read = await credit.balances(codes, currency)
        if (!read.ok) await stillConnected()
        return read
      },
    }
    return (deps.liveDeps ?? liveQuoteDeps)({ useDailyBudget: true }, {
      stored: deps.stored,
      shop: () => ({
        catalogue, rules: wooRulesSource({ maps, rows: ruleRows }), coupons: async (codes) => coupons(codes).catch(async (error: unknown) => {
          await stillConnected()
          throw error
        }),
        roles: wooRolesSource(), balances,
      }),
    })
  })

  return {
    ...comparisonDbPorts(client),
    missingSetting: async (kind) => {
      for (const key of [...(kind === 'LIVE' ? [CALCURATES_KEY_SETTING] : []), DUTIFY_KEY_SETTING]) if (!(await configured(key))) return key
      try {
        await readLiveFeeSettings(deps.stored)
      } catch (error) {
        if (error instanceof LiveSettingMissing) return error.setting
        throw error
      }
      // A stored value that cannot be used is named here; no row is judged by the engine itself.
      const free = await client.setting.findUnique({ where: { key: CART_FREE_SHIPPING_METHODS_KEY } })
      if (free && !parseFreeShippingMethods(free.value).ok) return CART_FREE_SHIPPING_METHODS_KEY
      for (const key of WC_KEYS) if (!(await configured(key))) return key
      return null
    },
    fixedPriceProducts: async () => shopOnly((await shop()).fixedPrices(maps)),
    aeliaMarkups: async () => shopOnly((await shop()).markups()),
    readOrder: async (externalOrderId) => (await shop()).order(externalOrderId),
    catalogue: async (order) => {
      try {
        return await catalogueOf(order)
      } catch (error) {
        if (error instanceof NotRead) return { ok: false, code: error.code }
        throw error
      }
    },
    liveDeps,
  }
}
