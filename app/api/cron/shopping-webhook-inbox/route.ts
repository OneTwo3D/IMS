import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { db } from '@/lib/db'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { processPendingWcWebhookEvents } from '@/lib/jobs/woocommerce/process-shopping-webhook-events'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { runCronWithLogging } from '@/lib/ops/cron-run'
import { cronRunResponse } from '@/lib/ops/cron-response'
import { cronOutcome, type ShoppingDrain, type ShoppingTick, type TrackingReconcileDrain } from '@/lib/ops/cron-outcomes'

type ConnectorTickResult = ShoppingTick
type DrainResult = ShoppingDrain

function normalizeCronError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runConnectorTick(input: {
  connector: 'woocommerce'
  pluginDisabledReason: string
  syncDisabledReason: string
  getSyncEnabled: () => Promise<boolean>
  processPendingEvents: () => Promise<ConnectorTickResult>
}): Promise<ConnectorTickResult> {
  try {
    if (!(await isIntegrationPluginEnabled(input.connector))) {
      return {
        skipped: true,
        reason: input.pluginDisabledReason,
        gates: { pluginEnabled: false, syncEnabled: null },
      }
    }

    if (!(await input.getSyncEnabled())) {
      return {
        skipped: true,
        reason: input.syncDisabledReason,
        gates: { pluginEnabled: true, syncEnabled: false },
      }
    }

    return await input.processPendingEvents()
  } catch (error) {
    console.warn('[shopping-webhook-inbox] connector tick failed', {
      connector: input.connector,
      error: normalizeCronError(error),
    })
    return {
      attempted: 0,
      processed: 0,
      failed: 1,
      deadLettered: 0,
      skipped: 0,
      error: normalizeCronError(error),
    }
  }
}

/**
 * Drain the durable storefront-completion jobs (o3d-zvec.15): the retry path for a WooCommerce completion
 * that failed (or never ran) after the order shipped. Gated on the plugin being enabled and NOT on
 * `wc_sync_enabled` — the status push has never been gated by that setting, and an order must not stay
 * `processing` in the storefront because inbound sync is switched off. Never throws.
 */
async function drainOrderCompletions(): Promise<DrainResult> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { processShoppingOrderCompletions } = await import('@/lib/shopping')
    return { ...(await processShoppingOrderCompletions()) }
  } catch (error) {
    console.warn('[shopping-webhook-inbox] order-completion drain failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

/**
 * Drain the durable storefront CANCEL / HOLD pushes (o3d-6ldlj), and surface any whose worker died. Same gate as
 * the completion drain: the plugin being enabled, NOT `wc_sync_enabled` (an IMS cancellation must not stay
 * unpushed because inbound sync is switched off). Separate from the completion drain so one failing never
 * hides the other. Never throws.
 */
async function drainOrderStatusPushes(): Promise<DrainResult> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { processShoppingOrderStatusPushes } = await import('@/lib/shopping')
    return { ...(await processShoppingOrderStatusPushes()) }
  } catch (error) {
    console.warn('[shopping-webhook-inbox] order-status-push drain failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

/**
 * Drain the queued storefront product statuses (a product archived in IMS, or back from it), and surface any whose worker
 * died. Same plugin gate as the other drains. Never throws.
 */
async function drainProductStatusPushes(): Promise<DrainResult> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { processShoppingProductStatusPushes } = await import('@/lib/shopping')
    return { ...(await processShoppingProductStatusPushes()) }
  } catch (error) {
    console.warn('[shopping-webhook-inbox] product-status drain failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

/**
 * Re-push tracking a crash after a shipment's commit lost (o3d-ekujm). OFF unless `wc_tracking_reconcile_enabled` is `true`; every
 * write passes the outbound hold. Same plugin gate as the other drains. Never throws.
 */
async function drainTrackingReconcile(): Promise<TrackingReconcileDrain> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { reconcileShoppingTrackingPushes } = await import('@/lib/shopping')
    return await reconcileShoppingTrackingPushes()
  } catch (error) {
    console.warn('[shopping-webhook-inbox] tracking reconcile failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

/**
 * Queue and drain the "show this order's invoice in My Account" publications. OFF unless `wc_invoice_document_enabled` is `true`; while it
 * is not, nothing is queued, claimed or sent. Same plugin gate as the other drains, separate so one failing never hides another. Never throws.
 */
async function drainInvoiceDocumentPublications(): Promise<DrainResult> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { processShoppingInvoiceDocumentPublications } = await import('@/lib/shopping')
    return { ...(await processShoppingInvoiceDocumentPublications()) }
  } catch (error) {
    console.warn('[shopping-webhook-inbox] invoice-document publication drain failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

/**
 * Queue and drain the TrackShip re-fires: for a shipped, tracked order TrackShip has no shipment for, ask the storefront to register the tracking
 * with TrackShip again, on a per-order back-off. OFF unless `trackship_refire_enabled` is `true`; while it is not, nothing is scanned, queued,
 * claimed or sent. Same plugin gate as the other drains, separate so one failing never hides another. Never throws.
 */
async function drainTrackshipRefires(): Promise<DrainResult> {
  try {
    if (!(await isIntegrationPluginEnabled('woocommerce'))) {
      return { skipped: true, reason: 'woocommerce_plugin_disabled' }
    }
    const { processShoppingTrackshipRefires } = await import('@/lib/shopping')
    return { ...(await processShoppingTrackshipRefires({ batch: true })) }
  } catch (error) {
    console.warn('[shopping-webhook-inbox] TrackShip re-fire drain failed', { error: normalizeCronError(error) })
    return { skipped: false, error: normalizeCronError(error) }
  }
}

async function getWcSyncEnabled(): Promise<boolean> {
  const enabled = await db.setting.findUnique({ where: { key: 'wc_sync_enabled' } })
  return enabled?.value === 'true'
}

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('shopping-webhook-inbox', { request })
  if (rateLimitErr) return rateLimitErr

  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  const { runId, result, outcomeClass, responseStatus } = await runCronWithLogging({
    jobName: 'shopping-webhook-inbox',
    run: async () => {
      // ONE CONNECTOR TICK TODAY. A second storefront was the other element of
      // this Promise.all and is archived. The per-connector tick helper, its two gate reasons and the
      // `connectors` envelope are deliberately kept: they are what a second storefront adds an
      // element to, and the response shape operators and the cron log already read stays stable.
      const [woocommerce] = await Promise.all([
        runConnectorTick({
          connector: 'woocommerce',
          pluginDisabledReason: 'woocommerce_plugin_disabled',
          syncDisabledReason: 'wc_sync_disabled',
          getSyncEnabled: getWcSyncEnabled,
          processPendingEvents: processPendingWcWebhookEvents,
        }),
      ])

      const orderCompletions = await drainOrderCompletions()
      const orderStatusPushes = await drainOrderStatusPushes()
      const productStatusPushes = await drainProductStatusPushes()
      const invoiceDocumentPublications = await drainInvoiceDocumentPublications()
      const trackingReconcile = await drainTrackingReconcile()
      const trackshipRefires = await drainTrackshipRefires()

      return { connectors: { woocommerce: { ...woocommerce, orderCompletions, orderStatusPushes, productStatusPushes, invoiceDocumentPublications, trackingReconcile, trackshipRefires } } }
    },
    outcomeOf: (result) => cronOutcome('shopping-webhook-inbox', result),
  })

  return cronRunResponse({ runId, result, outcomeClass, responseStatus })
}
