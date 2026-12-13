/**
 * IMS → WooCommerce partial-shipment writeback (G1 / onetwo3d-ims-vn92.1).
 *
 * WMS-neutral: any WMS connector that detects a split fulfilment despatching one
 * part at a time calls this — via the shopping facade (lib/shopping.ts) so a
 * different storefront can implement its own representation. It posts the
 * despatched part to the onetwoInventory Helper
 * plugin's signed `oti/v1/order/{id}/partial-shipment` route, which mirrors it
 * into the storefront's partial-shipment UI + customer emails.
 *
 * Signed exactly like the FX push: HMAC-SHA256 of the raw body with the shared
 * `wc_webhook_secret`, sent as `X-OTI-Signature`.
 */

import { createHmac, randomBytes } from 'node:crypto'

import { db } from '@/lib/db'
import { isOutboundWriteHeldError } from '@/lib/security/outbound-write-grant'
import { connectorFetch } from '@/lib/security/connector-fetch'
import { getSettingValues } from '@/lib/settings-store'
import { validateWooCommerceBaseUrl } from '../url-safety'
import { wooEgressHold } from '../producer-egress'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

const PUSH_TIMEOUT_MS = 15_000

/**
 * The custom WooCommerce status our own companion plugin moves a SPLIT order to after each WMS part
 * despatches (lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php, the
 * `$order->update_status('partial-shipped', ...)` fallback at ~:546-547, and the wphub path beside it).
 * It has no ShoppingStatusMapping row and no built-in reading, so without this name the completion
 * rule (completion-eligibility.ts) would read it as an unknown custom status and refuse to complete a
 * split order whose last part has just despatched (o3d-zvec.15). The ONE literal, here, in the module
 * whose writeback causes the status.
 */
export const WC_PARTIAL_SHIPPED_STATUS = 'partial-shipped'

export type WcPartialShipmentLine = { sku: string; qty: number }

export type WcPartialShipmentPush = {
  /** 1-based part number of this despatch. */
  part: number
  /** Total parts the order was split into. */
  totalParts: number
  trackingNumber?: string | null
  /** WMS shipment/despatch reference, if distinct from the tracking number. */
  shipmentNum?: string | null
  /** Lines despatched in this part (SKU + integer qty). */
  items: WcPartialShipmentLine[]
  /**
   * When the WMS despatched this part, if it said. Not sent: it is the business-event time the producer-side hold judges the
   * push by (a part despatched before the live-from instant belongs to the writer that owned the store then).
   */
  despatchedAt?: Date | null
}

export type PartialShipmentPushResult = {
  supported: boolean
  ok: boolean
  allDone?: boolean
  duplicate?: boolean
  skipped?: boolean
  /** The producer-side hold kept this IMS did not send it: not a failure, not a success, not queued. */
  shadowed?: boolean
  /** Why the hold kept it as a shadow, when it did. */
  shadowReason?: import('@/lib/security/producer-disposition-constants').ProducerReason
  error?: string
}

/**
 * Pure builder for the plugin request body — kept separate so the SKU/qty
 * normalisation and the wire shape can be unit-tested without HTTP. The wire
 * field names are snake_case to match the PHP handler.
 */
export function buildPartialShipmentBody(input: WcPartialShipmentPush): string {
  return JSON.stringify({
    part: Math.trunc(input.part),
    total_parts: Math.trunc(input.totalParts),
    tracking_number: input.trackingNumber ?? '',
    shipment_num: input.shipmentNum ?? '',
    items: input.items
      // Truncate first, then drop — so a fractional qty that floors to 0 (e.g. 0.5)
      // is dropped here rather than passing the filter and being silently discarded
      // by the PHP handler's integer cast.
      .map((line) => ({ sku: line.sku.trim(), qty: Math.trunc(line.qty) }))
      .filter((line) => line.sku !== '' && line.qty > 0),
  })
}

/** The path the route is served at, which is part of what is signed (it carries the order id). */
export function partialShipmentPath(orderId: string): string {
  return `/wp-json/oti/v1/order/${encodeURIComponent(orderId)}/partial-shipment`
}

/**
 * The signature helper plugin 1.5.3 and later require (header `X-OTI-Signature-V2`): HMAC-SHA256, hex, of
 * `timestamp \n METHOD \n path \n nonce \n body`. The path carries the order id and the nonce is single-use inside the 300 second window, so a captured request
 * cannot be pointed at another order or re-sent.
 */
export function signPartialShipmentV2(input: { timestamp: number; orderId: string; nonce: string; body: string }, secret: string): string {
  return createHmac('sha256', secret).update(`${input.timestamp}\nPOST\n${partialShipmentPath(input.orderId)}\n${input.nonce}\n${input.body}`).digest('hex')
}

/**
 * The legacy body-only signature (header `X-OTI-Signature`), which a helper plugin older than 1.5.3 checks and 1.5.3 ignores. It is replayable and covers
 * no order id: it is sent only so IMS keeps working against a store whose plugin is not upgraded yet.
 * REMOVE it (and this function) once every store runs plugin 1.5.3 or later; see docs/installation.md "Partial-shipment signature".
 */
export function signPartialShipmentLegacy(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

/**
 * Post one despatched part of a WC order to the helper plugin. Resolves the WC
 * external order id from the order's shopping link, mirroring pushImsTrackingToWc.
 * Returns `supported: false` when WC isn't configured so the facade can fan out
 * without special-casing; never throws.
 */
export async function pushPartialShipmentToWc(
  orderId: string,
  input: WcPartialShipmentPush,
): Promise<PartialShipmentPushResult> {
  const link = await db.shoppingOrderLink.findFirst({
    // A hand-linked order is managed entirely in IMS: nothing is written to the (refused) storefront order.
    where: { order: { id: orderId }, connector: 'woocommerce', handLinked: false },
    select: { externalOrderId: true },
  })
  if (!link?.externalOrderId) return { supported: true, ok: true, skipped: true }

  const config = await getSettingValues(['wc_url', 'wc_webhook_secret'])
  const url = config.get('wc_url') ?? ''
  const secret = config.get('wc_webhook_secret') ?? ''
  if (!url || !secret) {
    return { supported: false, ok: false, error: 'WooCommerce URL or webhook secret not configured' }
  }
  const validatedUrl = validateWooCommerceBaseUrl(url)
  if (!validatedUrl.ok) return { supported: true, ok: false, error: validatedUrl.error }

  // The last barrier of the producer-side hold (see ../producer-egress): nothing leaves while the destination is held.
  const egressHold = wooEgressHold()
  if (egressHold.held) return { supported: true, ok: false, shadowed: true, shadowReason: egressHold.reason, error: egressHold.notice }

  const body = buildPartialShipmentBody(input)
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = randomBytes(16).toString('hex')
  const endpoint = `${validatedUrl.normalizedUrl}${partialShipmentPath(link.externalOrderId)}`

  try {
    const res = await connectorFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OTI-Timestamp': String(timestamp),
        'X-OTI-Nonce': nonce,
        'X-OTI-Signature-V2': signPartialShipmentV2({ timestamp, orderId: link.externalOrderId, nonce, body }, secret),
        // Transition only (plugin < 1.5.3 checks this one; 1.5.3+ ignores it).
        'X-OTI-Signature': signPartialShipmentLegacy(body, secret),
      },
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    }, { connectorName: 'WooCommerce' })

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { supported: true, ok: false, error: `HTTP ${res.status}: ${describeUpstreamBody(text) || res.statusText}` }
    }
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; all_done?: boolean; duplicate?: boolean }
    return { supported: true, ok: json.ok !== false, allDone: json.all_done, duplicate: json.duplicate }
  } catch (e) {
    // A hold is reported with its own text, not as `String(e)` (which would prefix the error class).
    return { supported: true, ok: false, error: isOutboundWriteHeldError(e) ? e.message : String(e) }
  }
}
