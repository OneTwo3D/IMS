import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import { db } from '@/lib/db'
import { connectorFetch, ConnectorResponseTooLargeError, type ConnectorDnsLookup } from '@/lib/security/connector-fetch'
import { isUnsafeHost } from '@/lib/security/external-url-safety'
import { getProductMasterMap } from '../settings'
import { sniffMediaType } from './derivatives'
import { cleanAlt, MAX_IMAGE_BYTES, storeMedia, usableStorageRoot, type StoreMediaResult } from './store'

/**
 * A PICTURE BY ITS ADDRESS, for the import. The address is data from another system and is treated as hostile. It is asked through connectorFetch, which connects only to an address it has
 * judged in the request's own DNS lookup (so an answer that changes between check and use does not get through) and judges every redirect again. Narrower here: https on the usual port, public
 * addresses only (no allowance for private connector addresses), redirects only to the same host (or, where `allowedHosts` is given, to one of those), at most MAX_IMAGE_BYTES and FETCH_TIMEOUT_MS. What answers is judged by its bytes alone.
 */

export const FETCH_TIMEOUT_MS = 30_000
const MAX_URL_LENGTH = 2000
const MAX_REDIRECTS = 3
const NAME = 'Product picture'

export type IngestCode =
  | 'bad_url' | 'blocked_address' | 'redirect_refused' | 'fetch_failed' | 'gone' | 'timeout'
  | 'too_large' | 'bad_type' | 'not_a_picture' | 'scan_failed' | 'unreadable' | 'too_slow' | 'not_found' | 'not_configured' | 'not_master' | 'busy' | 'storage_failed'
export type IngestResult = { ok: true; mediaId: string; deduplicated: boolean; restored?: boolean } | { ok: false; code: IngestCode }

/** Public unicast only: on top of the connector rules, the special IPv4 block and every IPv6 range outside global unicast, or that carries an IPv4 address inside. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !isUnsafeHost(address) && !address.startsWith('192.0.0.')
  if (isIP(address) !== 6) return false
  const [first = '', second = ''] = address.toLowerCase().split(':')
  const leading = Number.parseInt(first || '0', 16)
  // 2000::/3, without Teredo (2001:0::/32) and 6to4 (2002::/16).
  return leading >= 0x2000 && leading <= 0x3fff && leading !== 0x2002 && !(leading === 0x2001 && Number.parseInt(second || '0', 16) === 0)
}

/** A refusal made here: the code comes from this, never from the words of an error (which may hold the address). */
class Refused extends Error {
  constructor(readonly code: IngestCode) {
    super(`${NAME} was not fetched (${code}).`)
  }
}

function publicOnly(lookup: ConnectorDnsLookup): ConnectorDnsLookup {
  return async (hostname) => {
    const addresses = await lookup(hostname)
    if (!addresses.every((entry) => isPublicAddress(entry.address))) throw new Refused('blocked_address')
    return addresses
  }
}

const systemLookup = async (hostname: string): Promise<LookupAddress[]> => dnsLookup(hostname, { all: true, verbatim: true })

function parseAddress(url: string): URL | null {
  if (url.length > MAX_URL_LENGTH) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  parsed.hash = ''
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port ? parsed : null
}

/** The first bytes of the picture formats there are, taken or not: what starts otherwise is not a picture, and a picture of a type that is not taken is `bad_type`. */
function looksLikeAPicture(bytes: Buffer): boolean {
  if (sniffMediaType(bytes, 'image')) return true
  const start = bytes.subarray(0, 1000).toString('latin1')
  return ['BM', 'II*\x00', 'MM\x00*', '\x00\x00\x01\x00', '\xff\x0a', '8BPS'].some((magic) => start.startsWith(magic))
    || start.slice(4, 8) === 'ftyp'
    || /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s/>]/i.test(start)
}

export async function ingestMediaFromUrl(
  args: { productId: string; url: string; externalImageId: string | null; alt: string | null },
  /** `cache`: the bytes by address, so that a picture used by several products of one family is downloaded once. */
  options: { lookup?: ConnectorDnsLookup; timeoutMs?: number; cache?: Map<string, Buffer>; allowedHosts?: ReadonlySet<string> } = {},
): Promise<IngestResult> {
  // Pictures the IMS masters are not taken from the shop.
  if ((await getProductMasterMap()).media === 'ims') return { ok: false, code: 'not_master' }
  if (!(await usableStorageRoot())) return { ok: false, code: 'not_configured' }
  if (!(await db.product.findUnique({ where: { id: args.productId }, select: { id: true } }))) return { ok: false, code: 'not_found' }

  const url = parseAddress(args.url)
  if (!url) return { ok: false, code: 'bad_url' }
  const host = url.hostname.replace(/^\[(.*)]$/, '$1')
  const allowed = (hop: URL) => (options.allowedHosts ? options.allowedHosts.has(hop.hostname) && !hop.port : hop.host === url.host)
  if (options.allowedHosts && !options.allowedHosts.has(url.hostname)) return { ok: false, code: 'bad_url' }
  // An address written as such is not looked up, so it is judged here.
  if (isUnsafeHost(host) || (isIP(host) && !isPublicAddress(host))) return { ok: false, code: 'blocked_address' }

  const held = options.cache?.get(url.toString())
  let bytes: Buffer
  if (held) bytes = held
  else {
    // One budget for connection, redirects and body, held here so that running out of it is known as such.
    const budget = options.timeoutMs ?? FETCH_TIMEOUT_MS
    const clock = new AbortController()
    const timer = setTimeout(() => clock.abort(new Error(`${NAME} request took too long.`)), budget)
    try {
      const response = await connectorFetch(url, { method: 'GET', headers: { accept: 'image/*' }, signal: clock.signal }, {
        connectorName: NAME,
        lookup: publicOnly(options.lookup ?? systemLookup),
        privateIpAllowlist: [],
        env: { ...process.env, CONNECTOR_FETCH_MAX_RESPONSE_BYTES: String(MAX_IMAGE_BYTES), CONNECTOR_FETCH_TIMEOUT_MS: String(budget + 5_000) },
        hopGate: ({ url: hop, redirectCount }) => {
          if (redirectCount > MAX_REDIRECTS || (redirectCount > 0 && (hop.protocol !== 'https:' || !allowed(hop)))) throw new Refused('redirect_refused')
          return null
        },
      })
      if (response.status !== 200) return { ok: false, code: response.status === 404 || response.status === 410 ? 'gone' : 'fetch_failed' }
      bytes = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (error instanceof Refused) return { ok: false, code: error.code }
      if (error instanceof ConnectorResponseTooLargeError) return { ok: false, code: 'too_large' }
      return { ok: false, code: clock.signal.aborted ? 'timeout' : 'fetch_failed' }
    } finally {
      clearTimeout(timer)
    }
    // Whatever answers 200 and is no picture of any kind (a maintenance page) may be another thing tomorrow.
    if (!looksLikeAPicture(bytes)) return { ok: false, code: 'not_a_picture' }
    options.cache?.set(url.toString(), bytes)
  }

  const alt = cleanAlt(args.alt) || null
  const result: StoreMediaResult = await storeMedia(
    { productId: args.productId, kind: 'image', bytes, userId: null },
    { sourceUrl: url.toString(), externalImageId: args.externalImageId, alt },
    // Asked for while the shop was the master; it may not be any more.
    { expectMaster: 'woo' },
  )
  return result
}
