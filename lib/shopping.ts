/**
 * Generic shopping facade — core code imports ONLY from here, never from connector modules.
 *
 * WHY EVERY DISPATCH IS STILL A `switch (connector)` WITH ONE ARM.
 * A second storefront was archived (see archive/connectors/README.md and the removal notes under
 * docs/archive/), so `ShoppingConnectorId` is a union of one and each of
 * the fifteen switches below has a single `case 'woocommerce'`. They are deliberately NOT inlined:
 * this file is the seam a second storefront is threaded through, and the switches are the list of ports it must
 * answer. Collapsing them to direct WooCommerce calls would delete that list, and re-deriving it
 * would mean re-reading every caller. Each switch is exhaustive over the union, so adding an id to
 * `SHOPPING_CONNECTORS` makes every port a `tsc` error until it is answered — which is the whole
 * value of keeping them.
 *
 * WHAT IS UNPROVEN WHILE ONE CONNECTOR SHIPS. `tests/connectors/shopping-contract.test.ts` drives
 * the generic layer with a fictitious `'newshop'` id, but nothing routes a second id through these
 * switches, because no second id exists to route. The genericity of THIS file is therefore
 * type-checked, not tested. See the archived storefront's removal note under docs/archive/, "What is no longer
 * proven".
 */

import type { StockSyncReason } from '@/app/generated/prisma/enums'
import type { SalesOrderStatus } from '@/app/generated/prisma/client'
import type { DeliveryStatus } from '@/lib/connectors/types'
import type { WcPartialShipmentPush } from '@/lib/connectors/woocommerce/sync/partial-shipment'
export type { WcPartialShipmentPush, WcPartialShipmentLine } from '@/lib/connectors/woocommerce/sync/partial-shipment'
import type { WmsOrderStatusMeta } from '@/lib/connectors/woocommerce/sync/wms-status'
export type { WmsOrderStatusMeta } from '@/lib/connectors/woocommerce/sync/wms-status'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { wooDrainHold } from '@/lib/connectors/woocommerce/producer-egress'
import { wooProducerSeam, wooProducerWouldShadow, type WooShadow } from '@/lib/connectors/woocommerce/producer-seam'
import { getShoppingConnector, SHOPPING_CONNECTORS, type ShoppingConnectorId } from '@/lib/connectors/shopping-registry'

/**
 * `shadowed` is the producer-side hold's answer and is NOT `success`, `skipped` or a failure to retry: the push was not sent and
 * nothing is queued; a shadow record was kept and `error` carries the single-sourced operator sentence. A caller that stamps
 * "pushed" on `success` is therefore never told a shadow was pushed, and a caller that logs failures can tell a shadow from one.
 */
export type PushProductMetadataResult = { success: boolean; skipped?: boolean; error?: string; shadowed?: boolean }
export type PushOrderDeliveryMetadataResult = {
  success: boolean
  skipped?: boolean
  error?: string
  shadowed?: boolean
  /** Why the hold kept the push as a shadow, when it did (only the partial-shipment push carries it). */
  shadowReason?: import('@/lib/security/producer-disposition-constants').ProducerReason
}
export type PushOrderStatusResult = {
  success: boolean
  skipped?: boolean
  shadowed?: boolean
  error?: string
  /** What the connector actually did (o3d-zvec.15). `success` is false only for read-failed / write-failed / error. */
  outcome?: import('@/lib/connectors/woocommerce/sync/order-status').WcStatusPushOutcome
}
export type FxRatePushConnectorResult = {
  connector: ShoppingConnectorId
  supported: boolean
  pushed: number
  errors: string[]
  /** The producer-side hold kept this push as a shadow: nothing was sent, and `errors` is empty (it is not a failure). */
  shadowed?: boolean
}
export type ShoppingConnectorInfo = { id: ShoppingConnectorId; name: string }
export type ShoppingWebhookResource = 'orders' | 'products' | 'refunds'
export type ShoppingExternalLink = {
  connectorId: ShoppingConnectorId
  connectorName: string
  label: string
  url: string
}
export type ShoppingProductLinkResult = { link: ShoppingExternalLink | null; error?: string }

// DELETED, NOT KEPT: `computeKitAvailability` and
// `buildShoppingStockUpdates` — a ~185-line connector-agnostic stock-update builder (kit
// availability, warehouse scoping, SKU/lifecycle skip accounting) whose ONLY caller was the
// archived storefront's `syncStock`. WooCommerce has never used it: `pushStockToWc` builds its own updates inside the
// connector, under its own advisory lock and settings snapshot.
//
// This is the WMS `stock-sync-helpers.ts` lesson repeating, and it is worth recording rather
// than quietly deleting: a module presented as the shared, connector-neutral layer was in fact a
// SECOND implementation that one connector used and the other did not. The generic-looking name was
// the only thing generic about it. A future storefront should expect to write its own builder (or to
// lift WooCommerce's out of the connector deliberately), not to find one waiting.
//
// Recoverable from the archived storefront connector's tag (see archive/connectors/README.md).
// `emitStockSyncSkipLog` below SURVIVES: the WooCommerce arm calls it directly.

async function emitStockSyncSkipLog(
  skipReasons: Record<string, number>,
  pushedCount: number,
  connector?: ShoppingConnectorId,
): Promise<void> {
  // Only emit when invoked from a sync run (connector tag set). Preview/utility
  // calls without a connector skip logging to avoid audit-trail noise.
  if (!connector) return
  const totalSkipped = Object.values(skipReasons).reduce((sum, count) => sum + count, 0)
  // Suppress completely-empty runs — nothing pushed and nothing skipped just
  // means the sync had no work to do (e.g., no syncable warehouses configured),
  // which is already visible in the sync run summary.
  if (totalSkipped === 0 && pushedCount === 0) return
  // Suppress healthy runs (everything pushed, nothing skipped) to avoid noise.
  if (totalSkipped === 0 && pushedCount > 0) return
  const { logActivity } = await import('@/lib/activity-log')
  await logActivity({
    entityType: 'SYNC',
    tag: 'sync',
    action: 'stock_sync_skip_summary',
    level: pushedCount === 0 ? 'WARNING' : 'INFO',
    description: `Stock sync ${pushedCount === 0 ? 'pushed nothing' : `pushed ${pushedCount} item(s)`}; skipped ${totalSkipped} to ${connector}`,
    metadata: { skipReasons, pushedCount, connector },
  })
}

/** The result every facade push returns for a unit of work the producer-side hold kept as a shadow. */
function shadowedPush(seam: WooShadow): { success: false; shadowed: true; error: string } {
  return { success: false, shadowed: true, error: seam.notice }
}

/** The business-event time of an order-level push: when the order shipped, else now. Read only when the hold is enforced. */
async function orderEventTime(orderId: string): Promise<Date | undefined> {
  const { db } = await import('@/lib/db')
  const order = await db.salesOrder.findUnique({ where: { id: orderId }, select: { shippedAt: true } })
  return order?.shippedAt ?? new Date()
}

async function listConfiguredShoppingConnectorIds(): Promise<ShoppingConnectorId[]> {
  const { db } = await import('@/lib/db')
  const [pluginState, url, key, secret] = await Promise.all([
    getIntegrationPluginState(),
    db.setting.findUnique({ where: { key: 'wc_url' } }),
    db.setting.findUnique({ where: { key: 'wc_consumer_key' } }),
    db.setting.findUnique({ where: { key: 'wc_consumer_secret' } }),
  ])

  const connectors: ShoppingConnectorId[] = []
  if (pluginState.woocommerce && url?.value && key?.value && secret?.value) connectors.push('woocommerce')
  return connectors
}

export async function listRunnableShoppingConnectorIds(): Promise<ShoppingConnectorId[]> {
  const configured = await listConfiguredShoppingConnectorIds()
  return configured.filter((id) => getShoppingConnector(id).available)
}

export async function listActiveShoppingConnectorInfo(): Promise<ShoppingConnectorInfo[]> {
  const connectors = await listConfiguredShoppingConnectorIds()
  return connectors.map((connector) => ({
    id: connector,
    name: getShoppingConnector(connector).label,
  }))
}

export async function getActiveShoppingConnectorInfo(): Promise<ShoppingConnectorInfo | null> {
  const connectors = await listActiveShoppingConnectorInfo()
  return connectors[0] ?? null
}

export async function syncShoppingConnectorStock(
  connector: ShoppingConnectorId,
  productIds?: string[],
  options?: { force?: boolean; webhookQty?: number | null },
) {
  switch (connector) {
    case 'woocommerce': {
      const { pushStockToWc } = await import('@/lib/connectors/woocommerce/sync/stock-sync')
      const result = await pushStockToWc({
        productIds: productIds && productIds.length > 0 ? [...new Set(productIds)] : undefined,
        forceAll: !productIds || productIds.length === 0,
        forceProductIds: options?.force && productIds ? [...new Set(productIds)] : [],
        source: options?.webhookQty != null ? 'WC_WEBHOOK' : 'MANUAL',
      })
      // Surface the same skip/push telemetry a connector with its own stock port emits,
      // derived from pushStockToWc's StockSyncResult. Emit whenever any product was
      // skipped or unmatched, regardless of whether other products synced
      // successfully — partial-run gaps still need audit visibility.
      const skipped = result.skipped ?? 0
      const unmatched = result.unmatched ?? 0
      const synced = result.synced ?? 0
      if (skipped > 0 || unmatched > 0) {
        await emitStockSyncSkipLog(
          {
            ...(skipped > 0 ? { wc_skipped: skipped } : {}),
            ...(unmatched > 0 ? { wc_unmatched_sku: unmatched } : {}),
          },
          synced,
          'woocommerce',
        )
      }
      return result
    }
  }
}

/** For a change that moves many products' sellable quantity at once: a full stock pass soon, instead of one job per product. */
export async function requestStockFullPass(): Promise<void> {
  const connectors = await listRunnableShoppingConnectorIds()
  for (const connector of connectors) {
    switch (connector) {
      case 'woocommerce': {
        const { requestWcStockFullPass } = await import('@/lib/connectors/woocommerce/sync/stock-full-pass-request')
        await requestWcStockFullPass()
        break
      }
    }
  }
}

export async function enqueueStockSync(
  productIds: string[],
  reason: Extract<StockSyncReason, 'IMS_CHANGE' | 'WC_WEBHOOK' | 'MANUAL'>,
  options?: { force?: boolean; webhookQty?: number | null },
): Promise<void> {
  const connectors = await listRunnableShoppingConnectorIds()
  await Promise.all(connectors.map(async (connector) => {
    switch (connector) {
      case 'woocommerce': {
        const { enqueueAndProcessImmediateWcStockSync } = await import('@/lib/connectors/woocommerce/sync/stock-sync-jobs')
        await enqueueAndProcessImmediateWcStockSync(productIds, reason, options)
        return
      }
    }
  }))
}

export async function pushProductMetadata(productId: string): Promise<PushProductMetadataResult> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return { success: false, error: 'No runnable shopping connector configured' }

  const results = await Promise.all(connectors.map(async (connector) => {
    switch (connector) {
      case 'woocommerce': {
        // Before the seam, so a push the settings forbid records no obligation either. A read
        // failure throws out of this callback and fails the push: unreadable is not consent.
        const { readWcProductPushDecision } = await import('@/lib/connectors/woocommerce/sync/product-push-gate')
        const decision = await readWcProductPushDecision()
        if (!decision.allowed) return { connector, result: { success: true, skipped: true, error: decision.message } }
        // The producer seam: with the hold enforced and the decision SHADOW, record it and send nothing.
        const seam = await wooProducerSeam({ operation: 'product.meta', subjectType: 'Product', subjectId: productId, payload: { productId } })
        if (!seam.proceed) return { connector, result: shadowedPush(seam) }
        const { pushImsProductToWc } = await import('@/lib/connectors/woocommerce/sync/product-sync')
        return { connector, result: await pushImsProductToWc(productId) }
      }
    }
  }))

  const failures = results.filter((entry) => !entry.result.success && !('skipped' in entry.result && entry.result.skipped) && !('shadowed' in entry.result && entry.result.shadowed))
  if (failures.length > 0) {
    return {
      success: false,
      error: failures.map((entry) => `${getShoppingConnector(entry.connector).label}: ${'error' in entry.result ? (entry.result.error ?? 'unknown error') : 'unknown error'}`).join('; '),
    }
  }
  const shadowed = results.find((entry) => 'shadowed' in entry.result && entry.result.shadowed)
  if (shadowed) return { success: false, shadowed: true, error: 'error' in shadowed.result ? shadowed.result.error : undefined }
  if (results.every((entry) => 'skipped' in entry.result && entry.result.skipped)) return { success: true, skipped: true }

  return { success: true }
}

export async function pushOrderDeliveryMetadata(
  orderId: string,
  options: { skipWcStatuses?: readonly string[] } = {},
): Promise<PushOrderDeliveryMetadataResult> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return { success: false, error: 'No runnable shopping connector configured' }

  const results = await Promise.all(connectors.map(async (connector) => {
    switch (connector) {
      case 'woocommerce': {
        const seam = await wooProducerSeam({
          operation: 'order.tracking',
          subjectType: 'SalesOrder',
          subjectId: orderId,
          payload: { orderId },
          resolveObligationAt: () => orderEventTime(orderId),
        })
        if (!seam.proceed) return { connector, result: shadowedPush(seam) }
        const { pushImsTrackingToWc } = await import('@/lib/connectors/woocommerce/sync/tracking-sync')
        return { connector, result: await pushImsTrackingToWc(orderId, options) }
      }
    }
  }))

  const failures = results.filter((entry) => !entry.result.success && !('skipped' in entry.result && entry.result.skipped) && !('shadowed' in entry.result && entry.result.shadowed))
  if (failures.length > 0) {
    return {
      success: false,
      error: failures.map((entry) => `${getShoppingConnector(entry.connector).label}: ${'error' in entry.result ? (entry.result.error ?? 'unknown error') : 'unknown error'}`).join('; '),
    }
  }
  const shadowed = results.find((entry) => 'shadowed' in entry.result && entry.result.shadowed)
  if (shadowed) return { success: false, shadowed: true, error: 'error' in shadowed.result ? shadowed.result.error : undefined }

  return { success: true, skipped: results.every((entry) => 'skipped' in entry.result && !!entry.result.skipped) }
}

/**
 * Re-push tracking that a crash between a shipment's commit and its post-commit push lost (o3d-ekujm). OFF unless
 * `wc_tracking_reconcile_enabled` is `true`. Every write goes through `pushOrderDeliveryMetadata` and so through the outbound hold.
 */
export async function reconcileShoppingTrackingPushes() {
  const { reconcileWcTrackingPushes } = await import('@/lib/connectors/woocommerce/sync/tracking-reconcile')
  return reconcileWcTrackingPushes()
}

/**
 * Push one despatched part of a split fulfilment to whichever shopping
 * connector(s) own the order. WMS-neutral: any WMS reconciler calls this via the
 * facade so the storefront representation stays connector-agnostic (WooCommerce
 * records a partial shipment today; a second storefront implements its own).
 */
export async function pushPartialShipmentToShopping(
  orderId: string,
  input: WcPartialShipmentPush,
): Promise<PushOrderDeliveryMetadataResult & { allDone?: boolean }> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return { success: false, error: 'No runnable shopping connector configured' }

  const results = await Promise.all(connectors.map(async (connector) => {
    switch (connector) {
      case 'woocommerce': {
        const seam = await wooProducerSeam({
          operation: 'order.partial-shipment',
          subjectType: 'SalesOrder',
          subjectId: `${orderId}:part-${Math.trunc(input.part)}`,
          payload: { orderId, part: input.part, totalParts: input.totalParts, trackingNumber: input.trackingNumber ?? null, items: input.items },
          summary: { part: Math.trunc(input.part), totalParts: Math.trunc(input.totalParts) },
          // The part's despatch time when the WMS gave one, else the time of this reconcile: the event is the despatch.
          obligationAt: input.despatchedAt ?? undefined,
          resolveObligationAt: async () => new Date(),
        })
        if (!seam.proceed) {
          return { connector, result: { supported: true, ok: false, shadowed: true, shadowReason: seam.reason, skipped: false, allDone: undefined, duplicate: undefined, error: seam.notice } }
        }
        const { pushPartialShipmentToWc } = await import('@/lib/connectors/woocommerce/sync/partial-shipment')
        return { connector, result: await pushPartialShipmentToWc(orderId, input) }
      }
    }
  }))

  const shadowedPart = results.find((entry) => entry.result.shadowed === true)
  if (shadowedPart) {
    return { success: false, shadowed: true, error: shadowedPart.result.error, ...('shadowReason' in shadowedPart.result && shadowedPart.result.shadowReason ? { shadowReason: shadowedPart.result.shadowReason } : {}) }
  }
  const failures = results.filter((entry) => entry.result.supported && !entry.result.ok && !entry.result.skipped)
  if (failures.length > 0) {
    return {
      success: false,
      error: failures.map((entry) => `${getShoppingConnector(entry.connector).label}: ${entry.result.error ?? 'unknown error'}`).join('; '),
    }
  }
  return {
    success: true,
    skipped: results.every((entry) => !!entry.result.skipped),
    allDone: results.some((entry) => entry.result.allDone),
  }
}

/**
 * Push the live WMS order status onto the order's storefront record so storefront admins
 * can see it (WooCommerce writes `_oti_wms_*` meta the companion plugin renders). WMS- and
 * storefront-neutral; a second storefront implements its own surface.
 */
/**
 * Whether every runnable storefront connector would hold the WMS-status push (the producer hold keeps it as a shadow). Asks the verdict
 * {@link pushWmsOrderStatusToShopping} itself asks, and records nothing, so a sweep can skip the whole batch instead of shadowing each order.
 * False when no connector is runnable (that is the caller's own skip, not a hold).
 */
export async function wmsOrderStatusPushHeld(): Promise<boolean> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return false
  return connectors.every((connector) => {
    switch (connector) {
      case 'woocommerce':
        return wooProducerWouldShadow('order.wms-status-meta')
    }
  })
}

export async function pushWmsOrderStatusToShopping(
  orderId: string,
  input: WmsOrderStatusMeta,
): Promise<PushOrderDeliveryMetadataResult> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return { success: false, error: 'No runnable shopping connector configured' }

  const results = await Promise.all(connectors.map(async (connector) => {
    switch (connector) {
      case 'woocommerce': {
        const seam = await wooProducerSeam({
          operation: 'order.wms-status-meta',
          subjectType: 'SalesOrder',
          subjectId: orderId,
          payload: { orderId, status: input.status, statusLabel: input.statusLabel, connectorLabel: input.connectorLabel },
          summary: { status: input.status },
        })
        if (!seam.proceed) return { connector, result: { ...shadowedPush(seam), skipped: false } }
        const { pushWmsOrderStatusToWc } = await import('@/lib/connectors/woocommerce/sync/wms-status')
        return { connector, result: await pushWmsOrderStatusToWc(orderId, input) }
      }
    }
  }))

  const shadowedStatus = results.find((entry) => 'shadowed' in entry.result && entry.result.shadowed === true)
  if (shadowedStatus) return { success: false, shadowed: true, error: shadowedStatus.result.error }
  const failures = results.filter((entry) => !entry.result.success && !entry.result.skipped)
  if (failures.length > 0) {
    return {
      success: false,
      error: failures.map((entry) => `${getShoppingConnector(entry.connector).label}: ${entry.result.error ?? 'unknown error'}`).join('; '),
    }
  }
  return { success: true, skipped: results.every((entry) => !!entry.result.skipped) }
}

/**
 * Push an IMS sales-order status change back to whichever shopping connector(s)
 * the order is linked to. Each connector's pusher resolves the order's own link
 * and no-ops if the order isn't linked to it, so this safely fans out to every
 * runnable connector. A connector with no IMS->store status push returns
 * `{ success: true, skipped: true }` rather than failing the order update.
 */
export async function pushSalesOrderStatus(orderId: string, status: SalesOrderStatus | 'RELEASED_FROM_HOLD'): Promise<PushOrderStatusResult> {
  const connectors = await listRunnableShoppingConnectorIds()
  if (connectors.length === 0) return { success: true, skipped: true }

  const results = await Promise.all(connectors.map(async (connector): Promise<{ connector: ShoppingConnectorId; result: PushOrderStatusResult }> => {
    switch (connector) {
      case 'woocommerce': {
        // Only the queue drains reach this (a job produced under a LIVE decision), so it asks the destination-level gate
        // and not a per-operation decision: a job found while the destination is held is handed back unsent, with no
        // new shadow record (the queued row is the work, and it stays as it is).
        const hold = wooDrainHold(undefined, 'order.status')
        if (hold.held) return { connector, result: { success: false, shadowed: true, error: hold.queuedNotice } }
        const { pushImsStatusToWc } = await import('@/lib/connectors/woocommerce/sync/order-status')
        const outcome = await pushImsStatusToWc(orderId, status)
        // A failed read, a refused write and a thrown error are FAILURES (o3d-zvec.15): this used to report
        // success unconditionally, so no caller could log or retry them. An ineligible order (cancelled
        // by hand, say) is not a failure — the connector left it alone on purpose — and `outcome` says so.
        if (outcome.kind === 'read-failed' || outcome.kind === 'write-failed' || outcome.kind === 'unconfirmed' || outcome.kind === 'error') {
          return { connector, result: { success: false, error: outcome.error, outcome } }
        }
        return { connector, result: { success: true, outcome } }
      }
    }
  }))

  const heldStatus = results.find((entry) => entry.result.shadowed === true)
  if (heldStatus) return { success: false, shadowed: true, error: heldStatus.result.error }
  const failures = results.filter((entry) => !entry.result.success && !entry.result.skipped)
  if (failures.length > 0) {
    return {
      success: false,
      error: failures.map((entry) => `${getShoppingConnector(entry.connector).label}: ${entry.result.error ?? 'unknown error'}`).join('; '),
      outcome: failures[0]?.result.outcome,
    }
  }

  return {
    success: true,
    skipped: results.every((entry) => !!entry.result.skipped),
    outcome: results.find((entry) => entry.result.outcome)?.result.outcome,
  }
}

/**
 * Durably schedule the storefront completion of an order, INSIDE the transaction that ships it (o3d-zvec.15).
 * Connector-neutral: each connector that completes orders owns its own job. Returns the job's idempotency
 * key for the post-commit immediate attempt, or null when no connector has anything to complete.
 */
export async function scheduleShoppingOrderCompletion(
  tx: Parameters<typeof import('@/lib/connectors/woocommerce/sync/order-completion-jobs').scheduleWcOrderCompletion>[0],
  input: { orderId: string; shippedAt: Date },
): Promise<string | null> {
  const { scheduleWcOrderCompletion } = await import('@/lib/connectors/woocommerce/sync/order-completion-jobs')
  return scheduleWcOrderCompletion(tx, input)
}

/** Drain/attempt the scheduled storefront completions (post-commit immediate attempt and the cron). */
export async function processShoppingOrderCompletions(options?: { idempotencyKeys?: string[]; limit?: number; now?: Date }) {
  const { processWcOrderCompletionJobs } = await import('@/lib/connectors/woocommerce/sync/order-completion-jobs')
  return processWcOrderCompletionJobs(options)
}

/**
 * Durably schedule the storefront CANCEL, HOLD or HOLD-RELEASE push for an order, INSIDE the transaction that flips it
 * (o3d-6ldlj). Connector-neutral: each connector that pushes these owns its own jobs. Returns the job's
 * reference for the post-commit immediate attempt, or null when no connector has anything to push.
 */
export async function scheduleShoppingOrderStatusPush(
  tx: Parameters<typeof import('@/lib/connectors/woocommerce/sync/order-status-jobs').scheduleWcOrderCancel>[0],
  input: { orderId: string; target: 'CANCELLED' | 'ON_HOLD' | 'RELEASED_FROM_HOLD'; flippedAt: Date },
): Promise<import('@/lib/connectors/woocommerce/sync/order-status-jobs').WcOrderStatusJobRef | null> {
  const { scheduleWcOrderCancel, scheduleWcOrderHold, scheduleWcOrderReleaseHold } = await import('@/lib/connectors/woocommerce/sync/order-status-jobs')
  switch (input.target) {
    case 'CANCELLED': return scheduleWcOrderCancel(tx, input)
    case 'ON_HOLD': return scheduleWcOrderHold(tx, input)
    case 'RELEASED_FROM_HOLD': return scheduleWcOrderReleaseHold(tx, input)
    default: {
      const unhandled: never = input.target
      throw new Error(`unhandled storefront status push target ${String(unhandled)}`)
    }
  }
}

/**
 * Queue a product's storefront status (archived in IMS, or back from it) on the transaction of the change. Connector-neutral:
 * each connector that pushes it owns its own job. False when the producer-side hold shadowed it.
 */
export async function scheduleShoppingProductStatusPush(
  tx: Parameters<typeof import('@/lib/connectors/woocommerce/sync/product-status-jobs').scheduleWcProductStatus>[0],
  productId: string,
): Promise<boolean> {
  const { scheduleWcProductStatus } = await import('@/lib/connectors/woocommerce/sync/product-status-jobs')
  return scheduleWcProductStatus(tx, productId)
}

/** Drain/attempt the queued storefront product statuses (post-commit immediate attempt and the cron). */
export async function processShoppingProductStatusPushes(options?: { productIds?: string[]; limit?: number; now?: Date }) {
  const { processWcProductStatusJobs } = await import('@/lib/connectors/woocommerce/sync/product-status-jobs')
  return processWcProductStatusJobs(options)
}

/** Drain/attempt the scheduled storefront cancel/hold pushes (post-commit immediate attempt and the cron). */
export async function processShoppingOrderStatusPushes(options?: { idempotencyKeys?: string[]; limit?: number; now?: Date }) {
  const { processWcOrderStatusJobs } = await import('@/lib/connectors/woocommerce/sync/order-status-jobs')
  return processWcOrderStatusJobs(options)
}

/** Queue and drain the storefront "show this order's invoice in My Account" publications. Does nothing while `wc_invoice_document_enabled` is not `true`. */
export async function processShoppingInvoiceDocumentPublications(options?: { idempotencyKeys?: string[]; limit?: number; now?: Date }) {
  const { processWcInvoiceDocumentPublications } = await import('@/lib/connectors/woocommerce/sync/invoice-document-jobs')
  return processWcInvoiceDocumentPublications(options)
}

/** The TrackShip re-fire sweep (off unless `trackship_refire_enabled` is `true`): register shipped orders, queue the looks that are due, drain. */
export async function processShoppingTrackshipRefires(options?: { idempotencyKeys?: string[]; limit?: number; now?: Date; batch?: boolean }) {
  const { processWcTrackshipRefires } = await import('@/lib/connectors/woocommerce/sync/trackship-refire-jobs')
  return processWcTrackshipRefires(options)
}

/**
 * Fan the current FX rate set out to every configured shopping connector so the
 * storefront, IMS and the accounting platform share one rate. Each connector
 * owns its own push + telemetry (e.g. WooCommerce records fxRatePushLog +
 * last_wc_fx_push_at for the settings UI). A connector with no FX push capability
 * reports `supported: false` and is skipped. Never throws per-connector
 * failures — they are returned so the caller can decide how to surface them.
 */
export async function pushFxRatesToConnectors(): Promise<FxRatePushConnectorResult[]> {
  const connectors = await listConfiguredShoppingConnectorIds()
  return Promise.all(connectors.map(async (connector): Promise<FxRatePushConnectorResult> => {
    switch (connector) {
      case 'woocommerce': {
        const { db } = await import('@/lib/db')
        const { logActivity } = await import('@/lib/activity-log')
        try {
          // The FX source is Aelia: IMS does not push rates at all. Before the producer seam, so no shadow record is left for a push that is not attempted.
          const { getFxRateSource } = await import('@/lib/currencies/fx-source')
          if ((await getFxRateSource()) === 'aelia') return { connector, supported: false, pushed: 0, errors: [] }
          // The producer seam: with the hold enforced and the decision SHADOW, record it and send nothing. Not a failure, so no
          // FAILED fxRatePushLog row and no WARNING: the log tells the operator what was sent, and nothing was.
          const seam = await wooProducerSeam({ operation: 'fx-rates', subjectType: 'FxRates', subjectId: 'current', payload: { kind: 'current-rates' } })
          if (!seam.proceed) return { connector, supported: true, pushed: 0, errors: [], shadowed: true }
          const { pushCurrentFxRatesToWc } = await import('@/lib/connectors/woocommerce/fx-rates')
          const pushResult = await pushCurrentFxRatesToWc()
          if (!pushResult.supported) return { connector, supported: false, pushed: 0, errors: [] }
          if (pushResult.retired) {
            // The store retired the receiver (helper plugin 1.3.0): a terminal refusal, logged once per run as SKIPPED, not FAILED, no WARNING, never retried.
            const { FX_PUSH_RETIRED_MESSAGE } = await import('@/lib/connectors/woocommerce/fx-rates')
            await db.fxRatePushLog.create({ data: { connector, ratesCount: 0, status: 'SKIPPED', errorMessage: FX_PUSH_RETIRED_MESSAGE } })
            return { connector, supported: false, pushed: 0, errors: [] }
          }
          if (pushResult.errors.length) {
            await db.fxRatePushLog.create({
              data: { connector, ratesCount: pushResult.pushed, status: 'FAILED', errorMessage: pushResult.errors.join('; ').slice(0, 500) },
            })
            await logActivity({
              entityType: 'SYNC', tag: 'sync', action: 'fx_rates_pushed', level: 'WARNING',
              description: `FX rate push to WooCommerce failed: ${pushResult.errors.join('; ').slice(0, 240)}`,
            })
          } else {
            await db.fxRatePushLog.create({ data: { connector, ratesCount: pushResult.pushed, status: 'OK' } })
            await db.setting.upsert({
              where: { key: 'last_wc_fx_push_at' },
              create: { key: 'last_wc_fx_push_at', value: new Date().toISOString() },
              update: { value: new Date().toISOString() },
            })
            await logActivity({
              entityType: 'SYNC', tag: 'sync', action: 'fx_rates_pushed',
              description: `Pushed ${pushResult.pushed} FX rate(s) to WooCommerce`,
            })
          }
          return { connector, supported: true, pushed: pushResult.pushed, errors: pushResult.errors }
        } catch (e) {
          await logActivity({
            entityType: 'SYNC', tag: 'sync', action: 'fx_rates_pushed', level: 'ERROR',
            description: `FX rate push threw: ${String(e).slice(0, 240)}`,
          })
          return { connector, supported: true, pushed: 0, errors: [String(e).slice(0, 240)] }
        }
      }
    }
  }))
}

export async function getOrderDeliveryStatus(orderId: string, opts: { strictDeliveredOnly?: boolean } = {}): Promise<DeliveryStatus | null> {
  const connectors = await listConfiguredShoppingConnectorIds()
  for (const connector of connectors) {
    switch (connector) {
      case 'woocommerce': {
        const { getWcDeliveryStatusForSalesOrder } = await import('@/lib/connectors/woocommerce/delivery')
        const status = await getWcDeliveryStatusForSalesOrder(orderId, opts)
        if (status) return status
        break
      }
    }
  }
  return null
}

export async function getExternalProductLinks(sku: string): Promise<{ links: ShoppingExternalLink[]; errors: string[] }> {
  const connectors = await listConfiguredShoppingConnectorIds()
  const links: ShoppingExternalLink[] = []
  const errors: string[] = []

  for (const connector of connectors) {
    switch (connector) {
      case 'woocommerce': {
        const { getWcProductExternalLink } = await import('@/lib/connectors/woocommerce/links')
        const result = await getWcProductExternalLink(sku)
        if (result.link) links.push(result.link)
        else if (result.error) errors.push(`WooCommerce: ${result.error}`)
        break
      }
    }
  }

  return { links, errors }
}

export async function getExternalProductLink(sku: string): Promise<ShoppingProductLinkResult> {
  const { links, errors } = await getExternalProductLinks(sku)
  if (links[0]) return { link: links[0] }
  return { link: null, error: errors[0] ?? 'No shopping connector configured' }
}

export async function hasExternalProductLink(productId: string): Promise<boolean> {
  const connectors = await listConfiguredShoppingConnectorIds()
  for (const connector of connectors) {
    switch (connector) {
      case 'woocommerce': {
        const { hasWcProductExternalLink } = await import('@/lib/connectors/woocommerce/links')
        if (await hasWcProductExternalLink(productId)) return true
        break
      }
    }
  }
  return false
}

export async function getSalesOrderAdminLinks(orderId: string): Promise<ShoppingExternalLink[]> {
  const connectors = await listConfiguredShoppingConnectorIds()
  const links: ShoppingExternalLink[] = []

  for (const connector of connectors) {
    switch (connector) {
      case 'woocommerce': {
        const { getWcSalesOrderAdminLink } = await import('@/lib/connectors/woocommerce/links')
        const link = await getWcSalesOrderAdminLink(orderId)
        if (link) links.push(link)
        break
      }
    }
  }

  return links
}

export async function getSalesOrderAdminLink(orderId: string): Promise<ShoppingExternalLink | null> {
  const links = await getSalesOrderAdminLinks(orderId)
  return links[0] ?? null
}

export async function handleShoppingWebhook(
  connector: ShoppingConnectorId,
  resource: ShoppingWebhookResource,
  request: Request,
  rawBody: string,
) {
  const pluginState = await getIntegrationPluginState()
  if (!pluginState[connector] && connector !== 'woocommerce') {
    // o3d-56b: other connectors have no durable-persist path for a disabled plugin, so they reject with a
    // retryable 423. WooCommerce falls through to handleWcWebhook, which verifies the signature and then
    // durably PERSISTS the delivery (deferred, replayed once re-enabled) instead of dropping it — a 423 would
    // depend entirely on WooCommerce's finite retry, after which the order is lost.
    //
    // STATICALLY UNREACHABLE FOR A REGISTERED ID TODAY, AND KEPT ON PURPOSE
    // With the second storefront archived, the only registered `connector` is
    // `'woocommerce'`, so no registered id can take this branch. It is the DEFAULT-DENY half of the
    // rule — a connector that has not declared a deferred-persist path must not have its deliveries
    // dropped while its plugin is off — and deleting it would mean the next connector's first
    // webhook is accepted by omission. `tests/shopping-dispatcher-disabled-persist.test.ts` still
    // drives it, with an id the union does not contain; that is a weaker subject than a second
    // shipped connector and is recorded in the removal note under docs/archive/.
    //
    // THE LABEL IS RESOLVED DEFENSIVELY, and that is not cosmetic: `getShoppingConnector` THROWS on
    // an id it does not know, so composing the refusal message out of it turned a refusal into a
    // 500 for exactly the id this branch exists to refuse. A dispatcher must not crash while saying
    // no.
    const label = SHOPPING_CONNECTORS.find((entry) => entry.id === connector)?.label ?? connector
    return Response.json({ error: `${label} plugin is disabled` }, { status: 423 })
  }

  switch (connector) {
    case 'woocommerce': {
      const { handleWcWebhook } = await import('@/lib/connectors/woocommerce/webhooks')
      return handleWcWebhook(resource, request, rawBody)
    }
  }

  // DEFAULT-DENY for an id with no webhook arm. Archiving the second storefront
  // removed the second `case`, and without this the switch would fall off its end and the function
  // would return `undefined` — which is a runtime crash in the route, not a refusal. A registered
  // connector that has not wired a webhook handler gets a named 501 instead.
  return Response.json(
    { error: `${connector} has no shopping webhook handler in this build` },
    { status: 501 },
  )
}

/**
 * czuf4: whether an empty inbound webhook body is acceptable for the given connector.
 * The generic webhook route consults this before enforcing a non-empty body so it never
 * hardcodes a connector's webhook quirks (WooCommerce sends unsigned pings / signed
 * action hooks with no payload). A new connector plugs in here + the registry; the route
 * needs no changes.
 */
export async function isEmptyShoppingWebhookBodyAllowed(
  connector: ShoppingConnectorId,
  request: Request,
): Promise<boolean> {
  switch (connector) {
    case 'woocommerce': {
      const { isEmptyWcWebhookBodyAllowed } = await import('@/lib/connectors/woocommerce/webhooks')
      return isEmptyWcWebhookBodyAllowed(request)
    }
  }

  // DEFAULT-DENY, and it has to be written rather than implied.
  // The archived storefront's arm used to BE this answer (`return false`), so archiving it left the
  // switch falling off its end and returning `undefined` for any id it does not name. `undefined` is
  // falsy, so the route happens to behave the same — which is precisely the kind of accident that
  // stops being true the first time a caller writes `=== false`. The rule is: a connector that has
  // not declared an empty-body quirk does not get one.
  return false
}
