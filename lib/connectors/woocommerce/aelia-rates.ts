/**
 * THE READ OF AELIA'S RATE TABLE through the onetwoInventory Helper plugin.
 *
 * GET <store base>/wp-json/oti/v1/aelia-rates, authenticated like the plugin's other signed endpoints: HMAC-SHA256 of the raw body (EMPTY for a GET), hex, in `X-OTI-Signature`, keyed with the
 * shared secret (`wc_webhook_secret`).
 *
 * THE TRANSPORT GUARDS. Every request is `connectorFetch` (URL and DNS validation, size and time bounds, the outbound-write hold on each hop). On top of that this module gives the seam a `hopGate`
 * built from HELPER_READ_ALLOWLIST: the GET allowlist for the plugin's own namespace, exact paths, each with the parameters it may carry (`ids` on the customer-roles read, the cache-buster `oti_nc` on the Aelia rates and incumbents reads, none on the others). Anything else, any other method, a foreign origin, any other query,
 * credentials in the URL, a fragment or a redirect is refused BEFORE it is sent, and `refuseRedirects` makes a redirect an error whose target is never requested. The method is not a parameter
 * of this module: a write cannot be asked for through it.
 *
 * This module only fetches and returns the parsed JSON; it decides nothing about the rates (lib/currencies/aelia-ingest.ts validates every field).
 */

import { createHmac, randomBytes } from 'node:crypto'

import { connectorFetch, type ConnectorFetchOptions } from '@/lib/security/connector-fetch'
import { validateWooCommerceBaseUrl } from './url-safety'

export const AELIA_RATES_PATH = '/wp-json/oti/v1/aelia-rates'
/** The incumbents probe (incumbent-plugins.ts): READ ONLY, signed over method, path, timestamp and nonce. */
export const INCUMBENTS_PATH = '/wp-json/oti/v1/incumbents'
/** The cart engine's four reference reads (cart-reference.ts): READ ONLY, signed like the incumbents probe. */
export const DISCOUNT_RULES_PATH = '/wp-json/oti/v1/cart-reference/discount-rules'
export const CUSTOMER_ROLES_PATH = '/wp-json/oti/v1/cart-reference/customer-roles'
export const FIXED_PRICE_PRODUCTS_PATH = '/wp-json/oti/v1/cart-reference/fixed-price-products'
export const CATALOGUE_MAP_PATH = '/wp-json/oti/v1/cart-reference/catalogue-map'
/** The product import's three reads (product-master-read.ts): READ ONLY, signed like the incumbents probe. The product read carries the id as the last part of its path. */
export const PRODUCT_MASTER_GROUPS_PATH = '/wp-json/oti/v1/product-master/translation-groups'
export const PRODUCT_MASTER_PRODUCT_PATH = '/wp-json/oti/v1/product-master/product'
export const PRODUCT_MASTER_TERMS_PATH = '/wp-json/oti/v1/product-master/terms'
const PAGE_RE = /^[1-9][0-9]{0,5}$/
const PATH_ID_RE = /^[1-9][0-9]{0,17}$/
/** The `ids` of the roles read: 1 to 100 comma-separated numbers, at most 700 characters. */
export const CUSTOMER_ROLE_IDS_RE = /^(?=.{1,700}$)[0-9]+(?:,[0-9]+){0,99}$/
const READ_TIMEOUT_MS = 15_000

/**
 * A random query parameter on the Aelia rates and incumbents reads, which a plugin before 1.5.4 also serves (it has no cart reference reads). A plugin before 1.5.4 does not mark its answers as not cacheable and ignores the parameter (it is not part of any signature): a page cache that stores
 * REST answers by address then stores each of ours under an address nobody else knows, never under the bare one.
 */
export const NO_CACHE_PARAM = 'oti_nc'
const NO_CACHE_VALUE_RE = /^[0-9a-f]{32}$/
export const noCacheValue = (): string => randomBytes(16).toString('hex')

/**
 * The GET allowlist for the helper plugin's namespace: exact path -> the query parameters allowed on it (name -> the one value, or the pattern, it may carry). A row with `id` allows the path
 * followed by one more part that matches it, and nothing else. Adding a read adds a row HERE.
 */
export const HELPER_READ_ALLOWLIST: ReadonlyArray<{ path: string; params: Readonly<Record<string, string | RegExp>>; id?: RegExp }> = [
  { path: AELIA_RATES_PATH, params: { [NO_CACHE_PARAM]: NO_CACHE_VALUE_RE } },
  { path: INCUMBENTS_PATH, params: { [NO_CACHE_PARAM]: NO_CACHE_VALUE_RE } },
  { path: DISCOUNT_RULES_PATH, params: {} },
  { path: CUSTOMER_ROLES_PATH, params: { ids: CUSTOMER_ROLE_IDS_RE } },
  { path: FIXED_PRICE_PRODUCTS_PATH, params: {} },
  { path: CATALOGUE_MAP_PATH, params: {} },
  { path: PRODUCT_MASTER_GROUPS_PATH, params: { page: PAGE_RE } },
  { path: PRODUCT_MASTER_PRODUCT_PATH, params: {}, id: PATH_ID_RE },
  { path: PRODUCT_MASTER_TERMS_PATH, params: { page: PAGE_RE } },
]

/** The decision the hop gate makes for one hop. A string refuses the hop (nothing is sent). Exported so a test drives it directly. */
export function helperReadHopRefusal(base: URL, hop: { method: string; url: URL; redirectCount: number }): string | null {
  if (hop.redirectCount !== 0) return 'redirect'
  if (hop.method !== 'GET') return 'method'
  if (hop.url.origin !== base.origin || hop.url.username || hop.url.password || hop.url.hash) return 'origin'
  const prefix = base.pathname.replace(/\/+$/, '')
  const rule = HELPER_READ_ALLOWLIST.find((r) => {
    if (!r.id) return hop.url.pathname === `${prefix}${r.path}`
    const root = `${prefix}${r.path}/`
    return hop.url.pathname.startsWith(root) && r.id.test(hop.url.pathname.slice(root.length))
  })
  if (!rule) return 'path'
  const seen = new Set<string>()
  for (const [name, value] of hop.url.searchParams) {
    const allowed = Object.hasOwn(rule.params, name) ? rule.params[name] : undefined
    const matches = allowed instanceof RegExp ? allowed.test(value) : allowed === value
    if (seen.has(name) || !matches) return 'parameter'
    seen.add(name)
  }
  return null
}

export type AeliaRatesReadResult =
  | { ok: true; body: unknown }
  | { ok: false; reason: 'not_configured' | 'unreachable' | 'http_status' | 'not_json'; message: string }

export type AeliaRatesReadDeps = {
  /** Test seam: the fetch seam itself. */
  fetchImpl?: typeof connectorFetch
  /** Test seam: the settings. Absent = the stored settings. */
  settings?: { url: string; secret: string }
  env?: ConnectorFetchOptions['env']
}

export async function readAeliaRatesFromWc(deps: AeliaRatesReadDeps = {}): Promise<AeliaRatesReadResult> {
  let url: string
  let secret: string
  if (deps.settings) {
    ({ url, secret } = deps.settings)
  } else {
    // Loaded here, not at the top: the store recorder reaches this file through cart-reference.ts and must not load the database client.
    const { getSettingValues } = await import('@/lib/settings-store')
    const config = await getSettingValues(['wc_url', 'wc_webhook_secret'])
    url = config.get('wc_url') ?? ''
    secret = config.get('wc_webhook_secret') ?? ''
  }
  if (!url || !secret) return { ok: false, reason: 'not_configured', message: 'WooCommerce URL or webhook secret not configured' }
  const validated = validateWooCommerceBaseUrl(url)
  if (!validated.ok) return { ok: false, reason: 'not_configured', message: validated.error }

  const base = new URL(validated.normalizedUrl)
  const endpoint = new URL(validated.normalizedUrl.replace(/\/+$/, '') + AELIA_RATES_PATH)
  endpoint.searchParams.set(NO_CACHE_PARAM, noCacheValue())
  const signature = createHmac('sha256', secret).update('').digest('hex')
  const send = deps.fetchImpl ?? connectorFetch
  let res: Response
  try {
    res = await send(endpoint, {
      method: 'GET',
      headers: { 'X-OTI-Signature': signature, Accept: 'application/json' },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    }, {
      connectorName: 'WooCommerce',
      env: deps.env,
      refuseRedirects: true,
      hopGate: (hop) => helperReadHopRefusal(base, hop),
    })
  } catch (e) {
    return { ok: false, reason: 'unreachable', message: `Could not read Aelia's rates: ${String(e).slice(0, 200)}` }
  }
  if (res.status < 200 || res.status > 299) {
    return { ok: false, reason: 'http_status', message: `The helper plugin answered HTTP ${res.status}. Is onetwoInventory Helper 1.3.0 or later installed and active, with the shared secret set?` }
  }
  try {
    return { ok: true, body: await res.json() }
  } catch {
    return { ok: false, reason: 'not_json', message: 'The helper plugin did not answer with JSON.' }
  }
}
