import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { connectorFetch } from '@/lib/security/connector-fetch'
import type { ShadowWcCredentials } from '@/lib/tax/eu-vat-shadow-http'

/**
 * THE COMPARISON'S OWN READS OF THE SHOP: one order, one product. GET only, one request, no retry, no redirect, a time limit. A failure is a code
 * word (`http_<status>`, or the shop's own error code where that is a plain word); no message, URL or body of an answer leaves this module.
 */

export type ShopCredentials = Extract<ShadowWcCredentials, { ok: true }>
type Fetch = typeof connectorFetch

// A ceiling only: what limits the read is connectorFetch's own limit (CONNECTOR_FETCH_TIMEOUT_MS, 30 seconds unless set), which is shorter.
const TIMEOUT_MS = 60_000
const CODE_RE = /^[a-z0-9_]{1,64}$/

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null)

type Answer = { ok: true; body: unknown } | { ok: false; status: number | null; code: string }

async function shopGet(creds: ShopCredentials, path: string, fetchImpl: Fetch): Promise<Answer> {
  try {
    const res = await fetchImpl(`${creds.url}/wp-json/wc/v3/${path}`, {
      method: 'GET',
      headers: { Authorization: `Basic ${Buffer.from(`${creds.key}:${creds.secret}`).toString('base64')}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }, { connectorName: 'WooCommerce', refuseRedirects: true })
    const json = (res.headers.get('content-type') ?? '').includes('application/json')
    if (!res.ok) {
      const said = json ? record(await res.json().catch(() => null))?.code : undefined
      return { ok: false, status: res.status, code: typeof said === 'string' && CODE_RE.test(said) ? said : `http_${res.status}` }
    }
    if (!json) return { ok: false, status: res.status, code: 'not_json' }
    try {
      return { ok: true, body: await res.json() }
    } catch {
      return { ok: false, status: res.status, code: 'unreadable' }
    }
  } catch {
    return { ok: false, status: null, code: 'request_failed' }
  }
}

export type ShopOrderRead = { ok: true; order: WcFullOrder } | { ok: false; code: string }

/** `not_found` only where the shop answers 404 and says it has no such order: any other failure says nothing about the order. */
export async function shopOrderGet(creds: ShopCredentials, externalOrderId: string, fetchImpl: Fetch = connectorFetch): Promise<ShopOrderRead> {
  if (!/^\d{1,12}$/.test(externalOrderId)) return { ok: false, code: 'bad_external_id' }
  const answer = await shopGet(creds, `orders/${externalOrderId}`, fetchImpl)
  if (!answer.ok) return { ok: false, code: answer.status === 404 && answer.code === 'woocommerce_rest_shop_order_invalid_id' ? 'not_found' : answer.code }
  if (String(record(answer.body)?.id) !== externalOrderId) return { ok: false, code: 'bad_order' }
  return { ok: true, order: answer.body as WcFullOrder }
}

/** The shop's GBP prices of a product or variation as they are now, with the sale's dates. */
export type ShopProduct = { regular: string | null; sale: string | null; saleFrom: string | null; saleTo: string | null; virtual: boolean }
/** `product: null`: the shop says it has no such product. */
export type ShopProductRead = { ok: true; product: ShopProduct | null } | { ok: false; code: string }

const PRODUCT_FIELDS = 'id,virtual,regular_price,sale_price,date_on_sale_from_gmt,date_on_sale_to_gmt'
/** The shop's codes for a product and for a variation it does not have. A generic code does not say which id it means. */
const GONE: ReadonlySet<string> = new Set(['woocommerce_rest_product_invalid_id', 'woocommerce_rest_product_variation_invalid_id'])
const PRICE_RE = /^\d+(\.\d+)?$/

/** Both return undefined where the field is absent or of another kind: the answer is then refused, never read as a default. */
const price = (value: unknown): string | null | undefined => (value === '' || value === null ? null : typeof value === 'string' && PRICE_RE.test(value) ? value : undefined)
const dated = (value: unknown): string | null | undefined => (value === null ? null : typeof value === 'string' && value !== '' ? value : undefined)

export async function shopProductGet(creds: ShopCredentials, productId: number, variationId: number, fetchImpl: Fetch = connectorFetch): Promise<ShopProductRead> {
  if (![productId, variationId].every((id) => Number.isSafeInteger(id) && id >= 0) || productId === 0) return { ok: false, code: 'bad_external_id' }
  const path = variationId ? `products/${productId}/variations/${variationId}` : `products/${productId}`
  const answer = await shopGet(creds, `${path}?${new URLSearchParams({ _fields: PRODUCT_FIELDS })}`, fetchImpl)
  if (!answer.ok) return answer.status === 404 && GONE.has(answer.code) ? { ok: true, product: null } : { ok: false, code: answer.code }
  const body = record(answer.body)
  const [regular, sale] = [price(body?.regular_price), price(body?.sale_price)]
  const [saleFrom, saleTo] = [dated(body?.date_on_sale_from_gmt), dated(body?.date_on_sale_to_gmt)]
  const virtual = body?.virtual
  if (!body || String(body.id) !== String(variationId || productId) || regular === undefined || sale === undefined || saleFrom === undefined || saleTo === undefined || typeof virtual !== 'boolean') {
    return { ok: false, code: 'bad_product' }
  }
  return { ok: true, product: { regular, sale, saleFrom, saleTo, virtual } }
}
