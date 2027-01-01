import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { WC_SETTINGS_VERSION_KEY, WC_SYNC_ADVISORY_LOCK_KEY } from '../sync-lock'
import { isWcOrderWebhookPrimaryActive, retryHeldWcSalesInvoiceReleases, runWcCancellationBackstop, syncNewWcOrders } from './order-import'
import { isWcProductWebhookPrimaryActive, retryFailedWcProductPushes, syncAllWcProducts } from './product-sync'
import { processQueuedWcStockSyncJobs } from './stock-sync-jobs'
import { queueRefundStockCorrections } from './refund-stock-correction'
import { pushStockToWc } from './stock-sync'
import { STOCK_FULL_PASS_REQUEST_KEY } from './stock-full-pass-request'

const ORDER_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000
const PRODUCT_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000
const STOCK_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000
/**
 * A daily cron fires at the same time each day, but the stamp it compares against is written a little BEFORE (the order and product
 * cursors are the read-start less an overlap) or AFTER (the stock stamp is the end of the pass) the previous run's start. Compared
 * against an exact 24 hours, a run that started seconds to minutes short of a day after the last stamp was "not due", and the next
 * chance was a day later: an effective cadence of up to 48 hours. A run within this slack of the interval is due.
 */
export const RECONCILE_DUE_TOLERANCE_MS = 60 * 60 * 1000

/** Whether a reconcile with this stamp (an ISO time, or nothing) is due at `nowMs`; a missing or unreadable stamp is due. */
export function isReconcileDue(lastStamp: string | null | undefined, nowMs: number, intervalMs: number): boolean {
  const lastTs = lastStamp ? Date.parse(lastStamp) : Number.NaN
  return !Number.isFinite(lastTs) || (nowMs - lastTs) >= intervalMs - RECONCILE_DUE_TOLERANCE_MS
}
// The forceAll stock reconcile reads WooCommerce for every candidate, about 0.13 s each on the stage catalogue, while the proxy
// in front of the app cuts a cron request at 60 s. It therefore works through the catalogue in id-ordered windows, saves the
// cursor after each, and stops starting windows once the request has used this much of its time. The next run continues.
const STOCK_RECONCILE_CHUNK_SIZE = 150
const STOCK_RECONCILE_REQUEST_BUDGET_MS = 20_000
/** The slice of that budget kept back for the product-push retry sweep: stock windows stop starting once only this much is left, so the sweep runs on every pass, including the ones that continue a multi-run reconcile. */
const PRODUCT_PUSH_RETRY_RESERVE_MS = 3_000
export const STOCK_RECONCILE_CURSOR_KEY = 'wc_stock_daily_reconcile_cursor'

function formatCursor(afterId: string, version: string, request: string | null): string {
  return JSON.stringify({ afterId, version, ...(request === null ? {} : { request }) })
}

function parseCursor(value: string): { afterId: string; version: string; request: string | null } | null {
  try {
    const parsed = JSON.parse(value) as { afterId?: unknown; version?: unknown; request?: unknown }
    return typeof parsed.afterId === 'string' && parsed.afterId !== '' && typeof parsed.version === 'string'
      ? { afterId: parsed.afterId, version: parsed.version, request: typeof parsed.request === 'string' ? parsed.request : null }
      : null
  } catch {
    return null
  }
}

type WcReconcileSkipped = { skipped: true; reason: string; reconciliationDue: boolean; lastReconciledAt: string | null }

/** What the reconcile reports, section by section. Written out so tests/ops/cron-outcome-fields.test.ts sees every failure field. */
export type WcReconcileResult = {
  orders?: Awaited<ReturnType<typeof syncNewWcOrders>> | WcReconcileSkipped
  /** The cancellation backstop (its own cursor; runs on every pass). */
  cancellations?: { errors: string[] }
  heldSalesInvoices?: Awaited<ReturnType<typeof retryHeldWcSalesInvoiceReleases>>
  products?: Awaited<ReturnType<typeof syncAllWcProducts>> | WcReconcileSkipped
  refundStockCorrections?: { error: string }
  /** The daily read of shop refunds IMS cannot book (absent while its switch is off or it is not due). */
  prestartRefunds?: import('./prestart-refund').PrestartRefundReadResult
  /** IMS-to-WooCommerce product pushes that failed earlier and were pushed again this pass. */
  productPushRetries?: { retried: number; resolved: number; remaining: number; deferred: number }
  /** The product-push retry sweep itself threw (its queue read or the shopping import), so no retry outcome is known this pass. */
  productPushRetrySweep?: { error: string }
  stock?: {
    queued: Awaited<ReturnType<typeof processQueuedWcStockSyncJobs>>
    sync?: Awaited<ReturnType<typeof pushStockToWc>>
    skipped?: true
    reason?: string
    reconciliationDue?: boolean
    lastReconciledAt?: string | null
    errors?: string[]
    chunks?: number
    synced?: number
    candidates?: number
    resumeAfter?: string | null
    reconciledAt?: string
  }
}

/**
 * o3d-hqvrp.106: product pushes IMS sent WooCommerce that failed before a successful write (an error answer, a timeout) are pushed again, but
 * only AFTER the stock queue and the stock reconcile, and only inside what is left of the request budget, so a slow store cannot starve the
 * stock backstop or run the request past the proxy cut-off. Each retry goes through the same gate and hold as the first push.
 */
/** Every exit of the run goes through here, so the product-push retry sweep runs after all the stock work, whichever way that ended. */
async function finishReconcile(results: WcReconcileResult, startedAt: number): Promise<WcReconcileResult> {
  await retryProductPushesWithinBudget(results, startedAt)
  await readPrestartRefunds(results, startedAt)
  return results
}

/** The daily read of shop orders with refunds that IMS does not hold (prestart-refund.ts; returns nothing while switched off or not due). Last: it never delays the stock work, and it starts no shop request once the whole run has used this much of its 60 s. */
const PRESTART_REFUND_READ_RUN_DEADLINE_MS = 40_000
async function readPrestartRefunds(results: WcReconcileResult, startedAt: number): Promise<void> {
  try {
    const { runWcPrestartRefundDailyRead } = await import('./prestart-refund')
    const read = await runWcPrestartRefundDailyRead(new Date(), { deadlineAtMs: startedAt + PRESTART_REFUND_READ_RUN_DEADLINE_MS })
    if (read) results.prestartRefunds = read
  } catch (error) {
    console.error('[wc-reconcile] the read of refunded orders failed', error)
    results.prestartRefunds = { orders: 0, created: 0, errors: [error instanceof Error ? error.message : String(error)] }
  }
}

async function retryProductPushesWithinBudget(results: WcReconcileResult, startedAt: number): Promise<void> {
  const deadlineAt = startedAt + STOCK_RECONCILE_REQUEST_BUDGET_MS
  if (Date.now() >= deadlineAt) return
  try {
    const { pushProductMetadata } = await import('@/lib/shopping')
    const retries = await retryFailedWcProductPushes(pushProductMetadata, { deadlineAt })
    if (retries.retried > 0 || retries.deferred > 0) results.productPushRetries = retries
  } catch (error) {
    console.error('[wc-reconcile] retrying failed product pushes failed', error)
    results.productPushRetrySweep = { error: error instanceof Error ? error.message : String(error) }
  }
}

export async function runWcReconcile(): Promise<WcReconcileResult> {
  const startedAt = Date.now()
  const results: WcReconcileResult = {}

  const webhookPrimaryActive = await isWcOrderWebhookPrimaryActive()
  if (!webhookPrimaryActive) {
    results.orders = await syncNewWcOrders({ mode: 'poll' })
  } else {
    const lastReconcile = await db.setting.findUnique({ where: { key: 'last_wc_order_reconcile_at' } })
    const reconcileDue = isReconcileDue(lastReconcile?.value, Date.now(), ORDER_RECONCILE_INTERVAL_MS)

    results.orders = reconcileDue
      ? await syncNewWcOrders({ mode: 'reconcile' })
      : {
          skipped: true,
          reason: 'webhook_primary_active',
          reconciliationDue: false,
          lastReconciledAt: lastReconcile?.value ?? null,
        }
  }

  // o3d-hqvrp.82: a cancellation or trash WooCommerce holds but no delivery brought. Every pass, independent of the order sweep's mode and
  // cursors (webhook-primary mode only reconciles orders daily).
  try {
    const cancellations = await runWcCancellationBackstop()
    if (cancellations.errors.length > 0) results.cancellations = { errors: cancellations.errors }
  } catch (error) {
    console.error('[wc-reconcile] cancellation backstop failed', error)
    results.cancellations = { errors: [`cancellation backstop: ${error instanceof Error ? error.message : String(error)}`] }
  }

  // o3d-k26m.6 round 4: THE DRIVER for a sales invoice held back for its number and not released.
  // A failed release leaves the hold PENDING, and the only other thing that would ever retry it is
  // another import of that order — which happens only if WooCommerce touches the order again, and
  // the number arriving was that touch. This runs on the cron's timer instead, so a hold stuck
  // behind a disconnected accounting connector is picked up when the connector comes back rather
  // than never. Unconditional: it is a database sweep of work already owed, not a WooCommerce call.
  results.heldSalesInvoices = await retryHeldWcSalesInvoiceReleases()

  const productEnabled = await db.setting.findUnique({ where: { key: 'wc_sync_product_enabled' } })
  if (productEnabled?.value === 'true') {
    const direction = await db.setting.findUnique({ where: { key: 'wc_sync_product_direction' } })
    if (!direction?.value || direction.value === 'from_wc' || direction.value === 'both') {
      const productWebhookPrimaryActive = await isWcProductWebhookPrimaryActive()
      if (!productWebhookPrimaryActive) {
        results.products = await syncAllWcProducts({ mode: 'poll' })
      } else {
        const lastReconcile = await db.setting.findUnique({ where: { key: 'last_wc_product_reconcile_at' } })
        const reconcileDue = isReconcileDue(lastReconcile?.value, Date.now(), PRODUCT_RECONCILE_INTERVAL_MS)

        results.products = reconcileDue
          ? await syncAllWcProducts({ mode: 'reconcile' })
          : {
              skipped: true,
              reason: 'webhook_primary_active',
              reconciliationDue: false,
              lastReconciledAt: lastReconcile?.value ?? null,
            }
      }
    }
  }

  const stockEnabled = await db.setting.findUnique({ where: { key: 'wc_stock_sync_enabled' } })
  if (stockEnabled?.value === 'true') {
    // Stock corrections that refunds still owe the store (a queue failure left them open): record their jobs first so this run processes them.
    try {
      const queuedCorrections = await queueRefundStockCorrections({ limit: 50 })
      // The call RETURNS its per-refund failures (obligations left open because recording their job failed) without throwing: carry them, not drop them.
      if (queuedCorrections.failed > 0) {
        results.refundStockCorrections = { error: `${queuedCorrections.failed} open refund stock correction(s) could not be queued (they stay open and are retried)` }
      }
    } catch (error) {
      console.error('[wc-reconcile] queueing open refund stock corrections failed', error)
      // Carried into the result, not dropped: the rest of the run goes on, and the cron exit status reads this (held-aware, by the error text).
      results.refundStockCorrections = { error: error instanceof Error ? error.message : String(error) }
    }
    const queued = await processQueuedWcStockSyncJobs({ limit: 100 })
    const lastReconcile = await db.setting.findUnique({ where: { key: 'last_wc_stock_daily_reconcile_at' } })
    const reconcileDue = isReconcileDue(lastReconcile?.value, Date.now(), STOCK_RECONCILE_INTERVAL_MS)

    // A pass that was cut short by the request budget carries on from its cursor on the next run, whether or not 24 hours have
    // passed: the daily stamp is only written when the pass reaches the end of the catalogue.
    const cursorRow = await db.setting.findUnique({ where: { key: STOCK_RECONCILE_CURSOR_KEY } })
    // The cursor is only meaningful for the store it was taken against: it carries the WooCommerce settings version, which a
    // credentials rebind or a product-id cache reset bumps. A cursor from another version (or one that cannot be read) is
    // dropped and the pass starts again from the beginning, still without a stamp until it finishes.
    const versionRow = await db.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
    const settingsVersion = versionRow?.value ?? '0'
    const saved = cursorRow?.value ? parseCursor(cursorRow.value) : null
    // A full pass somebody asked for (a warehouse entered or left the storefront stock). A pass that started before the request
    // begins again, and only the pass carrying the request clears it, so a request made while it runs is served by one more pass.
    const requestRow = await db.setting.findUnique({ where: { key: STOCK_FULL_PASS_REQUEST_KEY } })
    const request = requestRow?.value ?? null
    const restartedPass = cursorRow != null && (saved?.version !== settingsVersion || (request !== null && saved.request !== request))
    let cursor: string | null = restartedPass ? null : (saved?.afterId ?? null)
    if (reconcileDue || cursor != null || restartedPass || request !== null) {
      let chunks = 0
      let pushed = 0
      let candidatesTotal = 0
      for (;;) {
        const stock = await pushStockToWc({
          forceAll: true,
          source: 'DAILY_RECONCILIATION',
          chunk: { afterId: cursor, limit: STOCK_RECONCILE_CHUNK_SIZE },
        })
        // A push the producer-side hold shadowed did NOT reconcile anything: the daily stamp is what makes the next 24 hours
        // "not due", so stamping it would tell the live phase's first run that stock was just reconciled. Leave the stamp alone,
        // and say so in the result.
        // The same holds for a push the outbound-write hold refused before it read anything: nothing was reconciled.
        if (stock.shadowed === true || stock.held === true) {
          results.stock = {
            queued,
            sync: stock,
            skipped: true,
            reason: stock.held === true ? 'outbound_write_held' : 'producer_hold_shadowed',
            reconciliationDue: true,
            lastReconciledAt: lastReconcile?.value ?? null,
          }
          return finishReconcile(results, startedAt)
        }
        chunks++
        pushed += stock.synced
        if (stock.chunk) {
          candidatesTotal = stock.chunk.totalCandidates
          if (stock.chunk.nextCursor != null) {
            // The window was handled and there is more catalogue behind it. Remember where, then take another window only
            // while the request is still well inside the proxy's cut-off.
            cursor = stock.chunk.nextCursor
            await db.setting.upsert({
              where: { key: STOCK_RECONCILE_CURSOR_KEY },
              create: { key: STOCK_RECONCILE_CURSOR_KEY, value: formatCursor(cursor, settingsVersion, request) },
              update: { value: formatCursor(cursor, settingsVersion, request) },
            })
            if (Date.now() - startedAt < STOCK_RECONCILE_REQUEST_BUDGET_MS - PRODUCT_PUSH_RETRY_RESERVE_MS) continue
            results.stock = {
              queued,
              sync: stock,
              skipped: true,
              reason: 'reconciliation_continues_next_run',
              reconciliationDue: true,
              chunks,
              synced: pushed,
              candidates: candidatesTotal,
              resumeAfter: cursor,
              lastReconciledAt: lastReconcile?.value ?? null,
            }
            return finishReconcile(results, startedAt)
          }
        } else if (stock.aborted === true && cursor == null) {
          // Refused before any window was handled (the setting, the credentials or the warehouses). Nothing was reconciled, so
          // the pass stays due: no stamp, and the next run tries again as soon as the configuration is restored.
          results.stock = {
            queued,
            sync: stock,
            skipped: true,
            reason: 'reconciliation_refused',
            reconciliationDue: true,
            lastReconciledAt: lastReconcile?.value ?? null,
          }
          return finishReconcile(results, startedAt)
        } else {
          // The window was not handled: an outage or a credentials rebind cut it short, or a candidate in it did not complete
          // (a failed lookup, preflight page or push entry, a mapping that could not be saved, a duplicate external id, a kit
          // availability error). The pass is unfinished: keep the cursor, leave the stamp, and retry this window on the next
          // run. A product whose failure may clear (a failed lookup or push) therefore holds the pass here (permanent catalogue errors do not: see isPermanentWindowError), so every such run says so in the activity log
          // instead of retrying silently; the manual push remains available.
          await logActivity({
            entityType: 'SYNC', action: 'stock_reconcile_window', tag: 'sync', level: 'WARNING',
            description: `Daily stock reconcile window after ${cursor ?? 'the start'} is not complete (${stock.errors.length} error(s)); the pass is held at this window and no daily stamp is written`,
            metadata: { resumeAfter: cursor, message: stock.message, errors: stock.errors.slice(0, 10) },
          })
          results.stock = {
            queued,
            sync: stock,
            skipped: true,
            reason: 'reconciliation_window_incomplete',
            errors: stock.errors.slice(0, 10),
            reconciliationDue: true,
            chunks,
            resumeAfter: cursor,
            lastReconciledAt: lastReconcile?.value ?? null,
          }
          return finishReconcile(results, startedAt)
        }
        // The last window handled: the pass is over. Clearing the cursor and writing the stamp are ONE commit, and only while the
        // WooCommerce settings version is still the one this pass ran against. A credentials rebind or cache reset after the last
        // push would otherwise stamp the NEW store as reconciled; under the same advisory lock the rebind takes, it either lands
        // first (then this refuses and the pass stays due) or after (then the stamp is for the store that was reconciled).
        const now = new Date().toISOString()
        const committed = await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
          const current = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
          if ((current?.value ?? '0') !== settingsVersion) return false
          await tx.setting.deleteMany({ where: { key: STOCK_RECONCILE_CURSOR_KEY } })
          // By value: a newer request stays and makes the next run start another pass.
          if (request !== null) await tx.setting.deleteMany({ where: { key: STOCK_FULL_PASS_REQUEST_KEY, value: request } })
          await tx.setting.upsert({
            where: { key: 'last_wc_stock_daily_reconcile_at' },
            create: { key: 'last_wc_stock_daily_reconcile_at', value: now },
            update: { value: now },
          })
          return true
        })
        if (!committed) {
          results.stock = {
            queued,
            sync: stock,
            skipped: true,
            reason: 'settings_changed_before_stamp',
            reconciliationDue: true,
            lastReconciledAt: lastReconcile?.value ?? null,
          }
          return finishReconcile(results, startedAt)
        }
        results.stock = {
          queued,
          sync: stock,
          reconciledAt: now,
          ...(chunks > 1 || cursorRow ? { chunks } : {}),
        }
        break
      }
    } else {
      results.stock = {
        queued,
        skipped: true,
        reason: 'daily_reconciliation_not_due',
        reconciliationDue: false,
        lastReconciledAt: lastReconcile?.value ?? null,
      }
    }
  }

  return finishReconcile(results, startedAt)
}
