import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import { db } from '@/lib/db'
import { connectorFetch, type ConnectorDnsLookup } from '@/lib/security/connector-fetch'
import { isUnsafeHost } from '@/lib/security/external-url-safety'
import { getProductMasterMap } from '../settings'
import { MAX_IMAGE_BYTES, storeMedia, usableStorageRoot, type StoreMediaResult } from './store'

/**
 * A PICTURE BY ITS ADDRESS, for the import. The address is data from another system and is treated as hostile. It is asked through connectorFetch, which connects only to an address it has
 * judged in the request's own DNS lookup (so an answer that changes between check and use does not get through) and judges every redirect again. Narrower here: https on the usual port, public
 * addresses only (no allowance for private connector addresses), redirects only to the same host, at most MAX_IMAGE_BYTES and FETCH_TIMEOUT_MS. What answers is judged by its bytes alone.
 */

export const FETCH_TIMEOUT_MS = 30_000
const MAX_URL_LENGTH = 2000
const NAME = 'Product picture'

export type IngestCode =
  | 'bad_url' | 'blocked_address' | 'redirect_refused' | 'fetch_failed' | 'timeout'
  | 'too_large' | 'bad_type' | 'scan_failed' | 'unreadable' | 'not_found' | 'not_configured' | 'not_master'
export type IngestResult = { ok: true; mediaId: string; deduplicated: boolean } | { ok: false; code: IngestCode }

/** Public unicast only: on top of the connector rules, the special IPv4 block and every IPv6 range outside global unicast, or that carries an IPv4 address inside. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !isUnsafeHost(address) && !address.startsWith('192.0.0.')
  if (isIP(address) !== 6) return false
  const [first = '', second = ''] = address.toLowerCase().split(':')
  const leading = Number.parseInt(first || '0', 16)
  // 2000::/3, without Teredo (2001:0::/32) and 6to4 (2002::/16).
  return leading >= 0x2000 && leading <= 0x3fff && leading !== 0x2002 && !(leading === 0x2001 && Number.parseInt(second || '0', 16) === 0)
}

const BLOCKED = `${NAME} address is not a public one (blocked).`

function publicOnly(lookup: ConnectorDnsLookup): ConnectorDnsLookup {
  return async (hostname) => {
    const addresses = await lookup(hostname)
    if (!addresses.every((entry) => isPublicAddress(entry.address))) throw new Error(BLOCKED)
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

function failureCode(error: unknown): IngestCode {
  const message = error instanceof Error ? error.message : ''
  if (/redirect/i.test(message)) return 'redirect_refused'
  if (/blocked|cannot target/i.test(message)) return 'blocked_address'
  if (/timed out/i.test(message)) return 'timeout'
  if (/exceeds? .*bytes|exceeded \d+ bytes/i.test(message)) return 'too_large'
  return 'fetch_failed'
}

export async function ingestMediaFromUrl(
  args: { productId: string; url: string; externalImageId: string | null; alt: string | null },
  options: { lookup?: ConnectorDnsLookup; timeoutMs?: number } = {},
): Promise<IngestResult> {
  // Pictures the IMS masters are not taken from the shop.
  if ((await getProductMasterMap()).media === 'ims') return { ok: false, code: 'not_master' }
  if (!(await usableStorageRoot())) return { ok: false, code: 'not_configured' }
  if (!(await db.product.findUnique({ where: { id: args.productId }, select: { id: true } }))) return { ok: false, code: 'not_found' }

  const url = parseAddress(args.url)
  if (!url) return { ok: false, code: 'bad_url' }
  const host = url.hostname.replace(/^\[(.*)]$/, '$1')
  // An address written as such is not looked up, so it is judged here.
  if (isUnsafeHost(host) || (isIP(host) && !isPublicAddress(host))) return { ok: false, code: 'blocked_address' }

  let bytes: Buffer
  try {
    const response = await connectorFetch(url, { method: 'GET', headers: { accept: 'image/*' } }, {
      connectorName: NAME,
      lookup: publicOnly(options.lookup ?? systemLookup),
      privateIpAllowlist: [],
      env: { ...process.env, CONNECTOR_FETCH_MAX_RESPONSE_BYTES: String(MAX_IMAGE_BYTES), CONNECTOR_FETCH_TIMEOUT_MS: String(options.timeoutMs ?? FETCH_TIMEOUT_MS) },
      hopGate: ({ url: hop, redirectCount }) =>
        redirectCount > 0 && (hop.protocol !== 'https:' || hop.host !== url.host) ? `${NAME} redirect to another host is refused.` : null,
    })
    if (response.status !== 200) return { ok: false, code: 'fetch_failed' }
    bytes = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    return { ok: false, code: failureCode(error) }
  }

  const alt = args.alt?.replace(/[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, 500) || null
  const result: StoreMediaResult = await storeMedia(
    { productId: args.productId, kind: 'image', bytes, mime: '', originalName: '', userId: null },
    { sourceUrl: url.toString(), externalImageId: args.externalImageId, alt },
  )
  return result
}
