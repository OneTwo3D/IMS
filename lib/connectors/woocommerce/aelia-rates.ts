/**
 * THE READ OF AELIA'S RATE TABLE through the onetwoInventory Helper plugin.
 *
 * GET <store base>/wp-json/oti/v1/aelia-rates, authenticated like the plugin's other signed endpoints: HMAC-SHA256 of the raw body (EMPTY for a GET), hex, in `X-OTI-Signature`, keyed with the
 * shared secret (`wc_webhook_secret`).
 *
 * THE TRANSPORT GUARDS. Every request is `connectorFetch` (URL and DNS validation, size and time bounds, the outbound-write hold on each hop). On top of that this module gives the seam a `hopGate`
 * built from HELPER_READ_ALLOWLIST: the GET allowlist for the plugin's own namespace, exact paths, each allowing only the per-request unique parameter. Anything else, any other method, a foreign origin, any other query,
 * credentials in the URL, a fragment or a redirect is refused BEFORE it is sent, and `refuseRedirects` makes a redirect an error whose target is never requested. The method is not a parameter
 * of this module: a write cannot be asked for through it.
 *
 * This module only fetches and returns the parsed JSON; it decides nothing about the rates (lib/currencies/aelia-ingest.ts validates every field).
 */

import { createHmac, randomBytes } from 'node:crypto'

import { connectorFetch, type ConnectorFetchOptions } from '@/lib/security/connector-fetch'
import { getSettingValues } from '@/lib/settings-store'
import { validateWooCommerceBaseUrl } from './url-safety'

export const AELIA_RATES_PATH = '/wp-json/oti/v1/aelia-rates'
/** The incumbents probe (incumbent-plugins.ts): READ ONLY, signed over method, path, timestamp and nonce. */
export const INCUMBENTS_PATH = '/wp-json/oti/v1/incumbents'
const READ_TIMEOUT_MS = 15_000

/**
 * THE ONE QUERY PARAMETER OF A HELPER READ: a fresh random value per request, so that a page cache on the store (LiteSpeed keeps REST answers) cannot answer a read with a stored one. It is not part
 * of any signature and the plugin does not read it, so every plugin version accepts it.
 */
export const HELPER_READ_UNIQUE_PARAM = 'oti_read'
const HELPER_READ_UNIQUE_VALUE = /^[0-9a-f]{32}$/

/** The URL of one helper read: the store base, the path and this request's unique value. */
export function helperReadUrl(storeBaseUrl: string, path: string): URL {
  const url = new URL(storeBaseUrl.replace(/\/+$/, '') + path)
  url.searchParams.set(HELPER_READ_UNIQUE_PARAM, randomBytes(16).toString('hex'))
  return url
}

/** The GET allowlist for the helper plugin's namespace: exact path -> the query parameters allowed on it (name -> the shape its value must have). Adding a read adds a row HERE. */
export const HELPER_READ_ALLOWLIST: ReadonlyArray<{ path: string; params: Readonly<Record<string, RegExp>> }> = [
  { path: AELIA_RATES_PATH, params: { [HELPER_READ_UNIQUE_PARAM]: HELPER_READ_UNIQUE_VALUE } },
  { path: INCUMBENTS_PATH, params: { [HELPER_READ_UNIQUE_PARAM]: HELPER_READ_UNIQUE_VALUE } },
]

/** The decision the hop gate makes for one hop. A string refuses the hop (nothing is sent). Exported so a test drives it directly. */
export function helperReadHopRefusal(base: URL, hop: { method: string; url: URL; redirectCount: number }): string | null {
  if (hop.redirectCount !== 0) return 'redirect'
  if (hop.method !== 'GET') return 'method'
  if (hop.url.origin !== base.origin || hop.url.username || hop.url.password || hop.url.hash) return 'origin'
  const prefix = base.pathname.replace(/\/+$/, '')
  const rule = HELPER_READ_ALLOWLIST.find((r) => hop.url.pathname === `${prefix}${r.path}`)
  if (!rule) return 'path'
  const seen = new Set<string>()
  for (const [name, value] of hop.url.searchParams) {
    const shape = Object.hasOwn(rule.params, name) ? rule.params[name] : undefined
    if (seen.has(name) || !shape?.test(value)) return 'parameter'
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
    const config = await getSettingValues(['wc_url', 'wc_webhook_secret'])
    url = config.get('wc_url') ?? ''
    secret = config.get('wc_webhook_secret') ?? ''
  }
  if (!url || !secret) return { ok: false, reason: 'not_configured', message: 'WooCommerce URL or webhook secret not configured' }
  const validated = validateWooCommerceBaseUrl(url)
  if (!validated.ok) return { ok: false, reason: 'not_configured', message: validated.error }

  const base = new URL(validated.normalizedUrl)
  const endpoint = helperReadUrl(validated.normalizedUrl, AELIA_RATES_PATH)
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
