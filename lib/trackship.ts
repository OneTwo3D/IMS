/**
 * TrackShip API integration for delivery tracking.
 *
 * Two modes:
 * 1. "shopping_connector" — poll the active shopping connector for delivery status
 * 2. "trackship" — query TrackShip API directly
 */

import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getOrderDeliveryStatus } from '@/lib/shopping'
import { INTERNAL_STATUS_TRANSITION_AUTH_ONLY } from '@/lib/sales/status-transition-bypass'

// ---------------------------------------------------------------------------
// TrackShip API (direct)
// ---------------------------------------------------------------------------

type TrackShipResponse = {
  tracking_number: string
  shipping_provider: string
  tracking_status: string // e.g. "delivered", "in_transit", "out_for_delivery", "exception"
  est_delivery_date?: string
  last_event?: string
  last_event_time?: string
}

/**
 * Returns null when the lookup failed. `onFailure` is told when the failure is one a person has to fix (a refused key, a TrackShip outage or a
 * transport error), as opposed to the ordinary 4xx for a tracking number TrackShip does not know yet.
 */
export async function queryTrackShip(apiKey: string, trackingNumber: string, carrier: string, onFailure?: () => void): Promise<TrackShipResponse | null> {
  try {
    const res = await fetch('https://my.trackship.com/api/v1/get-tracking', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'trackship-api-key': apiKey,
      },
      body: JSON.stringify({
        tracking_number: trackingNumber,
        shipping_provider: carrier,
      }),
    })
    if (!res.ok) {
      await logActivity({
        entityType: 'SYSTEM',
        action: 'trackship_error',
        tag: 'sync',
        level: 'ERROR',
        description: `TrackShip API error: ${res.status} ${res.statusText}`,
        metadata: { trackingNumber, carrier, status: res.status },
        resolveUser: false,
      })
      if (res.status === 401 || res.status === 403 || res.status >= 500) onFailure?.()
      return null
    }
    const data = await res.json()
    return {
      tracking_number: trackingNumber,
      shipping_provider: carrier,
      tracking_status: data.tracking_status ?? data.shipment_status ?? 'unknown',
      est_delivery_date: data.est_delivery_date,
      last_event: data.last_event,
      last_event_time: data.last_event_time,
    }
  } catch (e) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'trackship_error',
      tag: 'sync',
      level: 'ERROR',
      description: `TrackShip API request failed: ${String(e)}`,
      metadata: { trackingNumber, carrier },
      resolveUser: false,
    })
    onFailure?.()
    return null
  }
}

// ---------------------------------------------------------------------------
// Mark a delivered order
// ---------------------------------------------------------------------------

type DeliveredTarget = { id: string; externalOrderNumber: string | null; source: string }
type MarkDeliveredDeps = {
  transition: (
    id: string,
    targetStatus: 'DELIVERED',
    extra?: { trackingNumber?: string; shipFromWarehouseId?: string },
    options?: { internalBypassToken?: symbol },
  ) => Promise<{ success: boolean; error?: string }>
  log: typeof logActivity
}

/**
 * Mark an order DELIVERED from a delivery-tracking poll.
 *
 * Routes through the real status-transition path rather than a raw status
 * write (audit C2): the transition re-validates the state machine under a lock
 * — so an order that moved to CANCELLED / REFUNDED / etc. between the SHIPPED
 * query and now is rejected, not silently overwritten — and runs the same side
 * effects a manual DELIVERED transition does (status_changed log, WooCommerce
 * status push, cache revalidation). The cron has no session, so it passes
 * INTERNAL_STATUS_TRANSITION_AUTH_ONLY to skip ONLY the sales.process
 * permission check; the state-machine guard still runs (unlike the WooCommerce
 * bypass token, which skips both).
 *
 * A symbol, not the `skipPermissionCheck: true` boolean this used to send: the
 * transition is a Server Action, so a boolean option crosses the RPC boundary
 * and any client could send it to bypass authorization outright (o3d-43oz).
 *
 * Dependency-injected so the routing + skip-on-reject behaviour is
 * unit-testable without the DB or external API.
 */
export async function markOrderDelivered(
  target: DeliveredTarget,
  deps: MarkDeliveredDeps,
): Promise<{ delivered: boolean }> {
  const result = await deps.transition(target.id, 'DELIVERED', undefined, {
    internalBypassToken: INTERNAL_STATUS_TRANSITION_AUTH_ONLY,
  })
  if (result.success) {
    await deps.log({
      entityType: 'SALES_ORDER',
      entityId: target.id,
      action: 'delivered',
      tag: 'sales',
      level: 'INFO',
      description: `Order ${target.externalOrderNumber} marked as delivered via ${target.source}`,
      metadata: { orderNumber: target.externalOrderNumber, source: target.source },
      resolveUser: false,
    })
    return { delivered: true }
  }
  // No longer in a state that can transition to DELIVERED (e.g. cancelled or
  // refunded after dispatch). Log and skip rather than forcing it.
  await deps.log({
    entityType: 'SALES_ORDER',
    entityId: target.id,
    action: 'delivery_status_skipped',
    tag: 'sales',
    level: 'WARNING',
    description: `Skipped marking order ${target.externalOrderNumber} delivered via ${target.source}: ${result.error ?? 'transition rejected'}`,
    metadata: { orderNumber: target.externalOrderNumber, source: target.source, error: result.error ?? null },
    resolveUser: false,
  })
  return { delivered: false }
}

const UNTRACKED_PAGE_SIZE = 200
/** Untracked shipped orders are only checked this many days after dispatch; older ones stay SHIPPED unless handled by hand. */
export const UNTRACKED_DELIVERY_CHECK_DAYS = 45

/**
 * SHIPPED orders linked to a WooCommerce order that carry no tracking number (neither on the order nor on a shipped shipment). Paged by id so
 * each read is bounded however many there are.
 */
async function findUntrackedShippedWooOrders(): Promise<Array<{ id: string; externalOrderNumber: string | null }>> {
  const out: Array<{ id: string; externalOrderNumber: string | null }> = []
  const cutoff = new Date(Date.now() - UNTRACKED_DELIVERY_CHECK_DAYS * 24 * 60 * 60 * 1000)
  let cursor: string | undefined
  for (;;) {
    const page = await db.salesOrder.findMany({
      where: {
        status: 'SHIPPED',
        trackingNumber: null,
        shipments: { none: { status: 'SHIPPED', trackingNumber: { not: null } } },
        // Dated by the shipments; the order's own shippedAt stands in only when no shipped shipment carries a date (or there is no shipment row).
        OR: [
          { shipments: { some: { status: 'SHIPPED', shippedAt: { gte: cutoff } } } },
          { shippedAt: { gte: cutoff }, shipments: { none: { status: 'SHIPPED', shippedAt: { not: null } } } },
        ],
        shoppingLinks: { some: { connector: 'woocommerce' } },
      },
      select: { id: true, externalOrderNumber: true },
      orderBy: { id: 'asc' },
      take: UNTRACKED_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    out.push(...page)
    if (page.length < UNTRACKED_PAGE_SIZE) break
    cursor = page[page.length - 1].id
  }
  return out
}

// Check delivery status for all shipped orders
// ---------------------------------------------------------------------------

export async function checkDeliveryStatus(): Promise<{ checked: number; delivered: number; failed?: number }> {
  const settings = await db.setting.findMany({
    where: { key: { in: ['delivery_tracking_enabled', 'delivery_tracking_source', 'trackship_api_key'] } },
  })
  const settingsMap = new Map(settings.map((s) => [s.key, s.value]))

  if (settingsMap.get('delivery_tracking_enabled') !== 'true') return { checked: 0, delivered: 0 }

  const deliverySource = settingsMap.get('delivery_tracking_source') ?? 'trackship'
  const useShoppingConnector = deliverySource === 'woocommerce' || deliverySource === 'shopping_connector'

  // Find shipped orders with tracking numbers
  const shippedOrders = await db.salesOrder.findMany({
    where: {
      status: 'SHIPPED',
      trackingNumber: { not: null },
    },
    select: {
      id: true,
      externalOrderNumber: true,
      trackingNumber: true,
      shippingService: true,
      shipments: {
        where: { status: 'SHIPPED', trackingNumber: { not: null } },
        select: { id: true, trackingNumber: true, shippingService: true },
      },
    },
  })

  // Orders IMS shipped without a tracking number (the dispatch does not require one). Only the shopping-connector source can see them: the
  // storefront status is read, and a staff-set Woo `delivered` is the evidence. TrackShip itself cannot be asked without a number.
  const untrackedOrders = useShoppingConnector ? await findUntrackedShippedWooOrders() : []

  let checked = 0
  let delivered = 0
  /** Lookups TrackShip refused or could not answer, and orders that could not be marked delivered. PRESENT ONLY WHEN NON-ZERO in the result. */
  let failed = 0

  // Hoisted: the transition module is loaded once, not per delivered order.
  const { applySalesOrderStatusTransition } = await import('@/app/actions/sales')

  const candidates = [
    ...shippedOrders.map((o) => ({ ...o, untracked: false })),
    ...untrackedOrders.map((o) => ({ ...o, trackingNumber: null, shippingService: null, shipments: [], untracked: true })),
  ]

  for (const order of candidates) {
    let isDelivered = false

    if (useShoppingConnector) {
      const result = await getOrderDeliveryStatus(order.id, order.untracked ? { strictDeliveredOnly: true } : {})
      if (result?.status === 'delivered') isDelivered = true
      checked++
    } else if (deliverySource === 'trackship') {
      // Query TrackShip API directly for each shipment tracking number
      const apiKey = settingsMap.get('trackship_api_key')
      if (!apiKey) continue

      // Check all shipment tracking numbers (or order-level tracking)
      const trackingEntries = order.shipments.length > 0
        ? order.shipments.map((s) => ({ tracking: s.trackingNumber!, carrier: s.shippingService ?? '' }))
        : order.trackingNumber ? [{ tracking: order.trackingNumber, carrier: order.shippingService ?? '' }] : []

      let allDelivered = trackingEntries.length > 0
      for (const entry of trackingEntries) {
        const result = await queryTrackShip(apiKey, entry.tracking, entry.carrier, () => { failed++ })
        if (result?.tracking_status !== 'delivered') {
          allDelivered = false
        }
        checked++
      }
      if (allDelivered && trackingEntries.length > 0) isDelivered = true
    }

    if (isDelivered) {
      const resolvedSource = useShoppingConnector ? 'shopping_connector' : 'trackship'
      try {
        const result = await markOrderDelivered(
          { id: order.id, externalOrderNumber: order.externalOrderNumber, source: resolvedSource },
          { transition: applySalesOrderStatusTransition, log: logActivity },
        )
        if (result.delivered) delivered++
      } catch (error) {
        // Isolate per-order failures (e.g. a transient DB error while logging)
        // so one bad order does not abort delivery processing for the rest.
        console.error(`[delivery-status] failed to mark order ${order.id} delivered:`, error)
        failed++
      }
    }
  }

  return { checked, delivered, ...(failed > 0 ? { failed } : {}) }
}
