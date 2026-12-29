/**
 * IMS → WooCommerce stock level sync.
 * Pushes available stock from warehouses with syncToStore=true.
 *
 * SKU resolution is cached on Product.externalProductId. First run resolves
 * unknown SKUs in bounded-parallel batches and persists the mapping;
 * subsequent runs are O(1) lookups by stored id.
 *
 * Drift handling (two lines of defence):
 *   1. Preflight — before any POST, cached externalProductIds are validated in
 *      bulk against the live WooCommerce catalog. Any id whose WC product
 *      no longer carries the expected SKU (deletion/recreation, id reuse,
 *      admin edit) is cleared and excluded from this run. Nothing is ever
 *      written to the wrong product.
 *   2. Post-response reconcile — the batch POST response is still checked
 *      per item as belt-and-braces for a race between preflight and push.
 *
 * Collision handling: if two IMS products resolve to the same WC id, or
 * persistence of a freshly resolved id fails (unique constraint), the
 * conflicting products are skipped entirely for this run and logged as
 * hard errors requiring manual reconciliation.
 *
 * Lookup error propagation: `wcFetch` errors during SKU resolution are
 * NOT treated as "SKU not in catalog". They're captured and surfaced in
 * `result.errors` so a WC outage produces actionable telemetry instead
 * of looking like a catalog mismatch.
 *
 * Concurrency-safety with credential rebinds: every WC API call in this
 * module uses a credentials snapshot taken at the start of the run, and
 * every externalProductId write is persisted inside a transaction that holds
 * a shared advisory lock and re-checks `wc_settings_version`. If an
 * operator rebinds credentials or resets the cache mid-run, the version
 * check fires and the sync aborts cleanly instead of writing old-store
 * ids into the freshly wiped cache. See `../sync-lock.ts`.
 */

import { scrubString } from '@/lib/observability/scrub'
import { enabledWmsConnectorIds } from '@/lib/connectors/wms/enabled-connector'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { isKitIgnoredComponentType } from '@/lib/products/kit-component-policy'
import { readReturnConditionCheckEnabled, sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { wcFetch, wcPost } from '../api'
import { commitDirtyOrderOutcome, loadDirtyOrdersForGuard, parseDirtySnapshot } from './stock-dirty-orders'
import { assertWcAttemptMayStillSend } from '../attempt-fence'
import { OutboundWriteHeldError, outboundWriteRefusal } from '@/lib/security/outbound-write-grant'
import { wooProducerSeam, type WooShadow } from '../producer-seam'
import { wooDrainHold } from '../producer-egress'
import { loadBackInStockDates } from '@/lib/domain/inventory/back-in-stock-date'
import {
  WC_SYNC_ADVISORY_LOCK_KEY,
  WC_SETTINGS_VERSION_KEY,
} from '../sync-lock'
import { WC_CREDENTIAL_SETTING_KEYS, resolveWcCredentialsFromRows } from '../credentials'
import type { ConnectorCredentials } from '../../types'
import {
  shouldForceWooZeroStock,
  WOO_STOCK_SYNC_PRODUCT_STATUSES,
} from '@/lib/products/lifecycle'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import type { WcFullProduct, StockSyncResult, WcVariation } from './types'
import { trustedStockBaselineMs, WC_STOCK_BASELINE_KEY, completedOrdersModifiedAfter, incompleteFullReadIsFresh, encodeIncompleteFullReadMarker, WC_COMPLETED_FULL_READ_INCOMPLETE_KEY, loadWcHeldUnitsByProduct, WC_COMPLETED_HISTORY_COVERED_KEY, WC_ORDER_RESET_MARKER_KEY, encodeCoveredHistoryBoundary, trustedCoveredHistoryBoundary, type HeldProductRef, type WcHeldUnitsDeps } from './stock-held-orders'

/** o3d-taro: the setting that turns the back-in-stock date push on. Absent or anything but 'true' is OFF (the default). */
export const WC_BACK_IN_STOCK_DATE_SETTING = 'wc_back_in_stock_date_enabled'
/** o3d-taro: the WooCommerce product meta key. Value is a plain YYYY-MM-DD date, or '' when there is no date to show. */
export const WC_ETA_DATE_META_KEY = '_oti_eta_date'

const SKU_LOOKUP_CONCURRENCY = 8
const WC_BATCH_SIZE = 100
const PREFLIGHT_PAGE_SIZE = 100
const WC_PUSH_BATCH_TX_TIMEOUT_MS = 15000
const WC_VARIATION_BATCH_SIZE = 100
const WC_STOCK_SYNC_CONNECTOR = 'woocommerce'

/**
 * `wcFetch` uses the connector HTTP client for DNS-safe outbound requests, but
 * transport failures still escape as thrown exceptions instead of populating the
 * `{ error }` field the partial-failure logic in this module relies on. Wrap
 * every call the sync path makes so a thrown transport error is normalized into
 * the same `{ data: null, error }` shape. Without this shim, a single network
 * blip would bypass preflight/lookup error collection and abort the entire sync
 * with no `recordAttempt()` or activity log, contradicting the module's
 * partial-failure contract.
 *
 * The `creds` argument is the sync-run credentials snapshot. Passing
 * it explicitly (instead of letting `wcFetch` re-read credentials from
 * the DB on every call) is what guarantees a single sync never hits a
 * mix of old-store and new-store endpoints when an operator rebinds
 * mid-run: every request in a run targets the store whose credentials
 * existed when the run started.
 */
// wcFetch encodes the HTTP status into the error string ("WC API error: 404 …").
// A 404 from /products/{id}/variations means the parent product is gone in WC.
function isWcNotFoundError(error: string): boolean {
  return /WC API error: 404\b/.test(error)
}

async function safeWcFetch(
  path: string,
  params: Record<string, string>,
  creds: ConnectorCredentials,
): Promise<{ data: unknown; error?: string }> {
  try {
    const { data, error } = await wcFetch(path, params, creds)
    return { data, error }
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    return { data: null, error: `WC fetch threw: ${msg}` }
  }
}

async function safeWcPost(
  path: string,
  body: unknown,
  creds: ConnectorCredentials,
): Promise<{ data: unknown; error?: string }> {
  try {
    // The writer-side cut-off, re-derived immediately before each stock write of a queued job (a no-op outside a drain's attempt).
    await assertWcAttemptMayStillSend()
    const { data, error } = await wcPost(path, body, creds)
    return { data, error }
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    return { data: null, error: `WC post threw: ${msg}` }
  }
}

/**
 * Transactional, advisory-lock-guarded snapshot of the credentials and
 * the current `wc_settings_version`. Taking the snapshot inside the
 * advisory-lock-held transaction guarantees that `saveWcCredentials` /
 * `resetWcProductIdCache` cannot interleave with the read: if they
 * commit before us, we see the already-bumped version and the new
 * credentials; if they commit after us, every subsequent
 * `persistMappingIfVersionMatches` observes the mismatch and aborts
 * the write. Reading the two settings in separate calls outside the
 * lock would create a window where we could capture old credentials
 * and the new version (or vice versa) — precisely the race Codex
 * flagged.
 */
async function snapshotSyncContext(): Promise<{
  creds: ConnectorCredentials | null
  syncVersion: string
}> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const rows = await tx.setting.findMany({
      where: {
        key: { in: [...WC_CREDENTIAL_SETTING_KEYS, WC_SETTINGS_VERSION_KEY] },
      },
    })
    const syncVersion = rows.find((row) => row.key === WC_SETTINGS_VERSION_KEY)?.value ?? '0'
    // o3d-ecbj: built by THE credential resolver, not by a second local copy of the same
    // three lines. The read stays here (it must happen inside this locked transaction);
    // only the interpretation is shared with getWcCredentials.
    const creds: ConnectorCredentials | null = resolveWcCredentialsFromRows(rows)
    return { creds, syncVersion }
  })
}

type BoundaryDb = Pick<typeof db, '$transaction'>

/**
 * Compare-and-set of the covered-history boundary (see stock-held-orders.ts). Returns true when written. Refused (false) when the connection
 * generation moved since the run began, or when a transaction reset began after the proving walk did.
 */
export async function persistCoveredHistoryBoundary(database: BoundaryDb, coveredAtMs: number, syncVersion: string, baselineUsedMs: number | null = null): Promise<boolean> {
  return database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const rows = await tx.setting.findMany({ where: { key: { in: [WC_SETTINGS_VERSION_KEY, WC_ORDER_RESET_MARKER_KEY, WC_COMPLETED_HISTORY_COVERED_KEY, WC_STOCK_BASELINE_KEY] } } })
    const get = (key: string) => rows.find((r) => r.key === key)?.value ?? null
    if ((get(WC_SETTINGS_VERSION_KEY) ?? '0') !== syncVersion) return false
    const reset = get(WC_ORDER_RESET_MARKER_KEY)
    if (reset && (Number.isNaN(Date.parse(reset)) || coveredAtMs < Date.parse(reset))) return false
    // The baseline the proof used must still be the stored one (a change committed since the run began withdraws or widens exemptions it relied on).
    if (trustedStockBaselineMs(get(WC_STOCK_BASELINE_KEY), syncVersion) !== baselineUsedMs) return false
    const existing = trustedCoveredHistoryBoundary(get(WC_COMPLETED_HISTORY_COVERED_KEY), syncVersion, reset, baselineUsedMs)
    if (existing !== null && Date.parse(existing) >= coveredAtMs) return false
    const value = encodeCoveredHistoryBoundary(coveredAtMs, syncVersion, baselineUsedMs)
    await tx.setting.upsert({ where: { key: WC_COMPLETED_HISTORY_COVERED_KEY }, create: { key: WC_COMPLETED_HISTORY_COVERED_KEY, value }, update: { value } })
    return true
  })
}

/**
 * Persist a resolved externalProductId, but only if the global settings
 * version still matches the value captured at sync start. Run inside
 * a transaction that holds the advisory lock so it is serialized
 * against any concurrent `saveWcCredentials` or `resetWcProductIdCache`.
 *
 *   - ok:true                 — wrote the mapping
 *   - reason:'version_changed' — credentials were rebound or cache was
 *                                reset mid-run; caller must abort the
 *                                whole sync to avoid further stale
 *                                writes
 *   - reason:'mapping_changed' — another writer claimed this product while we were
 *                                resolving it against WooCommerce (o3d-fsi). The write is
 *                                abandoned rather than overwriting the winner.
 *   - reason:'error'           — db.update failed (most commonly a
 *                                unique-constraint collision on
 *                                externalProductId — two IMS products
 *                                resolving to the same WC id)
 */
async function persistMappingIfVersionMatches(
  productId: string,
  externalId: number,
  expectedVersion: string,
): Promise<
  | { ok: true }
  | { ok: false; reason: 'version_changed' }
  | { ok: false; reason: 'mapping_changed' }
  | { ok: false; reason: 'collision'; error: string }
  | { ok: false; reason: 'error'; error: string }
> {
  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
      const row = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
      const current = row?.value ?? '0'
      if (current !== expectedVersion) {
        return { ok: false as const, reason: 'version_changed' as const }
      }
      // o3d-fsi: conditional, not blind. This resolver reads a NULL mapping, goes to
      // WooCommerce, and only then writes. If it blocks behind the product import in that
      // window, Postgres resumes it AFTER the import commits and a `where: { id }` update
      // would replace the mapping the import just claimed — leaving a row with one WC
      // object's type/parentId and another's externalProductId. This path does not hold the
      // import's SKU lock, so the predicate is what makes it safe.
      const { count } = await tx.product.updateMany({
        where: {
          id: productId,
          OR: [{ externalProductId: null }, { externalProductId: BigInt(externalId) }],
        },
        data: { externalProductId: BigInt(externalId) },
      })
      if (count === 0) return { ok: false as const, reason: 'mapping_changed' as const }
      return { ok: true as const }
    })
  } catch (e) {
    return classifyMappingPersistError(e)
  }
}

/**
 * Only a real unique-constraint violation (Prisma P2002: another product already holds this externalProductId) is a collision, and so
 * permanent. A pool timeout, dropped connection, deadlock or statement timeout is transient: it keeps its own message and holds the window.
 */
export function classifyMappingPersistError(e: unknown): { ok: false; reason: 'collision' | 'error'; error: string } {
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined
  return { ok: false, reason: code === 'P2002' ? 'collision' : 'error', error: String(e) }
}

type MappingInvalidationLog = {
  productId: string
  sku: string
  externalId: number
  reason: string
}

type MappingInvalidationOutcome =
  | { status: 'cleared'; log: MappingInvalidationLog }
  | { status: 'version_changed'; currentVersion: string }
  | { status: 'mapping_changed'; currentWcId: bigint | null }
  | { status: 'error'; error: string }

async function invalidateMappingIfVersionMatches(
  entry: { productId: string; sku: string; externalId: number },
  expectedVersion: string,
  reason: string,
): Promise<MappingInvalidationOutcome> {
  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
      const row = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
      const currentVersion = row?.value ?? '0'
      if (currentVersion !== expectedVersion) {
        return { status: 'version_changed' as const, currentVersion }
      }

      const product = await tx.product.findUnique({
        where: { id: entry.productId },
        select: { externalProductId: true },
      })
      if (product?.externalProductId !== BigInt(entry.externalId)) {
        return {
          status: 'mapping_changed' as const,
          currentWcId: product?.externalProductId ?? null,
        }
      }

      // o3d-fsi: the read above established the premise; clearing has to re-assert it, or a
      // mapping claimed between the two is wiped.
      const cleared = await tx.product.updateMany({
        where: { id: entry.productId, externalProductId: BigInt(entry.externalId) },
        data: { externalProductId: null },
      })
      if (cleared.count === 0) {
        return { status: 'mapping_changed' as const, currentWcId: null }
      }
      return {
        status: 'cleared' as const,
        log: {
          productId: entry.productId,
          sku: entry.sku,
          externalId: entry.externalId,
          reason,
        },
      }
    })
  } catch (e) {
    return { status: 'error', error: String(e) }
  }
}

export type PushEntry = {
  productId: string
  sku: string
  externalId: number
  payload: {
    id: number
    stock_quantity: number
    manage_stock: boolean
    cost_of_goods_sold?: { values: { defined_value: string }[] }
    /** o3d-taro: only present when the back-in-stock date push is enabled AND the value changed or is non-empty. */
    meta_data?: { key: string; value: string }[]
  }
  /**
   * o3d-taro: the date this push settles for the product ('' = cleared). Undefined whenever the feature is off, so nothing about the
   * push or its persisted state changes. Never sent to WooCommerce (only `payload` is).
   */
  etaDate?: string
}

export type VariantPushEntry = PushEntry & {
  parentWcId: number
}

type EffectiveTarget = {
  externalId: number
  parentWcId?: number
}

export type CandidateProduct = {
  id: string
  sku: string
  type: 'SIMPLE' | 'VARIANT' | 'KIT' | 'BOM'
  lifecycleStatus: ProductLifecycleStatus
  externalProductId: bigint | null
  parent: { sku: string; externalProductId: bigint | null } | null
  productComponents: {
    componentId: string
    qty: Prisma.Decimal
    component: {
      type: 'SIMPLE' | 'VARIABLE' | 'VARIANT' | 'KIT' | 'BOM' | 'NON_INVENTORY'
      lifecycleStatus: ProductLifecycleStatus
    }
  }[]
}

function isVariationCandidate(product: Pick<CandidateProduct, 'parent'>): boolean {
  return product.parent != null
}

export type StockPushProgressSnapshot = {
  phase: 'resolving' | 'verifying' | 'pushing'
  processed: number
  synced: number
  total: number
}

type PushStockOptions = {
  productIds?: string[]
  forceProductIds?: string[]
  forceAll?: boolean
  /**
   * Handle only one window of the candidate catalogue: the next `limit` candidates (in id order) after `afterId`. Used by the
   * daily forceAll reconcile so one cron request reads WooCommerce for a bounded slice instead of the whole catalogue. Ignored
   * unless `forceAll` is set and the push is unscoped. The result's `chunk.nextCursor` says where the next window starts.
   */
  chunk?: { afterId: string | null; limit: number }
  source?: string
  /** Called before the first batch (with the total) and after every batch. */
  onProgress?: (snapshot: StockPushProgressSnapshot) => void | Promise<void>
}

async function persistSuccessfulPushState(
  tx: Prisma.TransactionClient,
  entries: Array<PushEntry | VariantPushEntry>,
): Promise<void> {
  const pushedAt = new Date()
  for (const entry of entries) {
    await tx.stockSyncState.upsert({
      where: {
        connector_productId: {
          connector: WC_STOCK_SYNC_CONNECTOR,
          productId: entry.productId,
        },
      },
      create: {
        connector: WC_STOCK_SYNC_CONNECTOR,
        productId: entry.productId,
        lastPushedQty: entry.payload.stock_quantity,
        lastPushedAt: pushedAt,
        lastPushedRemoteId: String(entry.externalId),
        ...(entry.etaDate !== undefined ? { lastPushedEtaDate: entry.etaDate } : {}),
      },
      update: {
        lastPushedQty: entry.payload.stock_quantity,
        lastPushedAt: pushedAt,
        lastPushedRemoteId: String(entry.externalId),
        ...(entry.etaDate !== undefined ? { lastPushedEtaDate: entry.etaDate } : {}),
      },
    })
  }
}

type WcBatchUpdateItem = {
  id: number
  sku?: string
  error?: { code?: string; message?: string }
}

type BatchReconcileOutcome = {
  successEntries: PushEntry[]
  skipped: number
  errors: string[]
  invalidations: MappingInvalidationLog[]
}

async function invalidateMappingInLockedTx(
  tx: Prisma.TransactionClient,
  entry: { productId: string; sku: string; externalId: number },
  reason: string,
): Promise<
  | { status: 'cleared'; log: MappingInvalidationLog }
  | { status: 'mapping_changed'; currentWcId: bigint | null }
> {
  const product = await tx.product.findUnique({
    where: { id: entry.productId },
    select: { externalProductId: true },
  })
  if (product?.externalProductId !== BigInt(entry.externalId)) {
    return {
      status: 'mapping_changed',
      currentWcId: product?.externalProductId ?? null,
    }
  }

  // o3d-fsi: same re-assertion as above — the read is a snapshot, the write must be conditional.
  const cleared = await tx.product.updateMany({
    where: { id: entry.productId, externalProductId: BigInt(entry.externalId) },
    data: { externalProductId: null },
  })
  if (cleared.count === 0) {
    return { status: 'mapping_changed', currentWcId: null }
  }
  return {
    status: 'cleared',
    log: {
      productId: entry.productId,
      sku: entry.sku,
      externalId: entry.externalId,
      reason,
    },
  }
}

// o3d-hqvrp.100: every run clamps to min(snapshot, fresh) ONCE, before a batch loop that can run for minutes, so a later batch could post an
// older, higher figure over a lower one a concurrent job had pushed meanwhile (and record it as lastPushedQty, hiding the echo). Each batch now
// re-reads current availability for its own products and clamps down, and that read + the POST run under one in-process lock so the order
// in which runs read is the order in which they write. (Across server processes only the shorter per-batch window remains.)
let stockPushLockTail: Promise<void> = Promise.resolve()

export async function withStockPushLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = stockPushLockTail
  let release!: () => void
  stockPushLockTail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    return await fn()
  } finally {
    release()
  }
}

/** Stock ids a batch's availability depends on: the products and every component beneath them, nested kits included. */
function stockIdsForBatch(batch: PushEntry[], productById: Map<string, CandidateProduct>): string[] {
  const ids = new Set<string>()
  const visit = (id: string, depth: number) => {
    if (ids.has(id) || depth > 12) return
    ids.add(id)
    for (const component of productById.get(id)?.productComponents ?? []) visit(component.componentId, depth + 1)
  }
  for (const entry of batch) visit(entry.productId, 0)
  return [...ids]
}

export type BatchClampContext = {
  productById: Map<string, CandidateProduct>
  whIds: string[]
  heldByProduct: ReadonlyMap<string, number> | undefined
  /** o3d-taro: the back-in-stock date push is on. A clamp to 0 then recomputes the date meta exactly as the normal path does. */
  etaEnabled?: boolean
  previousStateByProductId?: ReadonlyMap<string, { lastPushedEtaDate: string | null }>
}

/**
 * Lower (never raise) each entry's quantity to what is available now. A database error here never aborts the run: the batch is sent
 * unclamped (exactly what it would have been before the clamp existed) and the failure is logged.
 */
async function clampBatchToCurrentStock(batch: PushEntry[], ctx: BatchClampContext): Promise<void> {
  const batchProducts = batch
    .map((entry) => ctx.productById.get(entry.productId))
    .filter((product): product is CandidateProduct => product != null)
  if (batchProducts.length === 0) return
  let fresh: Map<string, number>
  try {
    fresh = await computeFreshAvailableByProduct(
      batchProducts,
      ctx.productById,
      ctx.whIds,
      stockIdsForBatch(batch, ctx.productById),
      ctx.heldByProduct,
    )
  } catch (error) {
    console.error('[wc-stock-push] could not re-read current stock for a batch; sending it unclamped', error)
    await logActivity({
      entityType: 'SYNC', action: 'stock_sync_clamp_failed', tag: 'sync', level: 'WARNING',
      description: `Stock push could not re-read current stock for a batch of ${batch.length}; the batch was sent unclamped`,
      metadata: { error: error instanceof Error ? error.message : String(error), skus: batch.slice(0, 10).map((entry) => entry.sku) },
    }).catch(() => undefined)
    return
  }
  const loweredToZero: PushEntry[] = []
  for (const entry of batch) {
    const available = fresh.get(entry.productId)
    if (available === undefined) continue
    const clamped = Math.floor(Math.min(entry.payload.stock_quantity, available))
    if (clamped < entry.payload.stock_quantity) {
      const wasPositive = entry.payload.stock_quantity > 0
      entry.payload.stock_quantity = clamped
      if (wasPositive && clamped <= 0) loweredToZero.push(entry)
    }
  }
  if (!ctx.etaEnabled || loweredToZero.length === 0) return
  // The date meta was decided from the pre-clamp quantity. A product now at 0 gets the same treatment as one that was at 0 to begin with:
  // only a simple stockable product can carry a date, and only committed, dated, not-late supply produces one.
  const eligible = loweredToZero.filter((entry) => {
    const product = ctx.productById.get(entry.productId)
    return product != null && (product.type === 'SIMPLE' || product.type === 'VARIANT') && !shouldForceWooZeroStock(product.lifecycleStatus)
  })
  if (eligible.length === 0) return
  try {
    const dates = await loadBackInStockDates(eligible.map((entry) => entry.productId))
    for (const entry of eligible) {
      const etaDate = dates.get(entry.productId) ?? ''
      entry.etaDate = etaDate
      if (etaDate !== '' || (ctx.previousStateByProductId?.get(entry.productId)?.lastPushedEtaDate ?? '') !== '') {
        entry.payload.meta_data = [{ key: WC_ETA_DATE_META_KEY, value: etaDate }]
      } else {
        delete entry.payload.meta_data
      }
    }
  } catch (error) {
    // The quantity is already lowered (safe); only the date is left as decided before the clamp, to be corrected by the next push.
    console.error('[wc-stock-push] could not look up the back-in-stock date after a clamp to 0', error)
  }
}

async function pushBatchWithFence(
  batch: PushEntry[],
  creds: ConnectorCredentials,
  expectedVersion: string,
): Promise<
  | { status: 'version_changed'; currentVersion: string }
  | { status: 'batch_error'; error: string }
  | { status: 'ok'; outcome: BatchReconcileOutcome }
> {
  const precheck = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const versionRow = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const currentVersion = versionRow?.value ?? '0'
    if (currentVersion !== expectedVersion) {
      return { status: 'version_changed' as const, currentVersion }
    }
    return { status: 'ok' as const }
  }, {
    timeout: WC_PUSH_BATCH_TX_TIMEOUT_MS,
  })
  if (precheck.status === 'version_changed') {
    return precheck
  }

  const { data, error } = await safeWcPost('/products/batch', {
    update: batch.map((e) => e.payload),
  }, creds)

  if (error) {
    return { status: 'batch_error' as const, error }
  }

  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const versionRow = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const currentVersion = versionRow?.value ?? '0'
    if (currentVersion !== expectedVersion) {
      return { status: 'version_changed' as const, currentVersion }
    }
    const outcome = await reconcileBatchResponse(tx, batch, data)

    for (const entry of outcome.successEntries) {
      await tx.shoppingSyncLog.create({
        data: {
          direction: 'TO_CONNECTOR',
          status: 'SYNCED',
          entityType: 'StockLevel',
          externalId: String(entry.externalId),
          payload: JSON.parse(JSON.stringify({ stock_quantity: entry.payload.stock_quantity })),
          syncedAt: new Date(),
        },
      })
    }

    await persistSuccessfulPushState(tx, outcome.successEntries)

    return { status: 'ok' as const, outcome }
  }, {
    timeout: WC_PUSH_BATCH_TX_TIMEOUT_MS,
  })
}

/**
 * o3d-hqvrp.101: errors that retrying the window can never clear, because they describe the catalogue and not a failed call: a variant
 * whose parent has no SKU in IMS, an ambiguous SKU (the catalogue must be deduplicated), a kit cycle, an externalProductId collision.
 * They stay in `errors` (reported, logged) but do not withhold the window's completion: otherwise one such product would hold the daily
 * reconcile at its window for ever and every product after it would never be reconciled. Transient errors (a failed lookup, a rebind,
 * a failed push) still hold the window.
 */
const PERMANENT_WINDOW_ERROR = /^(KIT cycle detected|externalProductId collision|lookup failure for SKU .+?: (variant has no parent SKU in IMS|ambiguous))/
export function isPermanentWindowError(message: string): boolean {
  return PERMANENT_WINDOW_ERROR.test(message)
}

// A gate-refusal result: the run was refused before any work started. Marked
// `aborted` so a manual push surfaces it as an error and the job queue
// retains the job for retry (see shouldRetainJob) instead of treating it as
// a benign "nothing to push" no-op. Not for benign empty outcomes — those are
// built inline with aborted unset.
function gateRefusalResult(message: string): StockSyncResult {
  return {
    synced: 0, skipped: 0, errors: [],
    candidates: 0, matched: 0, unmatched: 0,
    pushed: false, message, unmatchedSkuSample: [],
    aborted: true,
  }
}

// The producer-side hold kept this push as a shadow: nothing was sent. `aborted` makes any caller that does not know about
// shadows read it as "not pushed" (never as a benign no-op or a success); `shadowed` lets the callers that do know say why.
function shadowedStockResult(seam: WooShadow): StockSyncResult {
  return { ...gateRefusalResult(seam.notice), shadowed: true }
}

// The outbound-write hold refuses every stock write this process would send, so the push is refused BEFORE its read phase. Without
// this the run first reads WooCommerce for every candidate product (minutes on a full catalogue) and only then has its
// write refused at the transport, which is how a held stage ran the daily reconcile for two minutes to send nothing.
function heldStockResult(message: string): StockSyncResult {
  return { ...gateRefusalResult(message), held: true }
}

/**
 * The window of an id-ordered candidate list a chunked push handles: the next `limit` ids after `afterId`, and the id to resume
 * after (null when this window reaches the end).
 */
export function selectChunkWindow<T extends { id: string }>(
  orderedCandidates: readonly T[],
  chunk: { afterId: string | null; limit: number },
): { window: T[]; nextCursor: string | null } {
  const after = chunk.afterId
  const remaining = after == null ? orderedCandidates : orderedCandidates.filter((p) => p.id > after)
  const window = remaining.slice(0, Math.max(1, chunk.limit))
  const nextCursor = remaining.length > window.length ? (window[window.length - 1]?.id ?? null) : null
  return { window, nextCursor }
}

type HeldReadDb = Pick<typeof db, 'setting' | '$transaction'>

/**
 * The unreserved-order read of one push: bounds the completed-order read (sweep cursors, else the persisted boundary, else the retry throttle),
 * runs it, commits the dirty-order outcome, persists a proven boundary and records or clears the incomplete-read marker. Exported for the
 * integration test; `depsOverride` lets it serve the store's order pages without a network.
 */
export async function resolveWcHeldUnits(database: HeldReadDb, creds: ConnectorCredentials, syncVersion: string, depsOverride: Partial<WcHeldUnitsDeps> = {}) {
  const cursorRows = await database.setting.findMany({ where: { key: { in: ['last_wc_order_sync_at', 'last_wc_order_reconcile_at', WC_COMPLETED_HISTORY_COVERED_KEY, WC_ORDER_RESET_MARKER_KEY, WC_COMPLETED_FULL_READ_INCOMPLETE_KEY, WC_STOCK_BASELINE_KEY] } } })
  const cursorValue = (key: string) => cursorRows.find((r) => r.key === key)?.value ?? null
  const baselineMs = trustedStockBaselineMs(cursorValue(WC_STOCK_BASELINE_KEY), syncVersion)
  const completedBound = completedOrdersModifiedAfter(cursorValue('last_wc_order_sync_at'), cursorValue('last_wc_order_reconcile_at'), trustedCoveredHistoryBoundary(cursorValue(WC_COMPLETED_HISTORY_COVERED_KEY), syncVersion, cursorValue(WC_ORDER_RESET_MARKER_KEY), baselineMs))
  const incompleteReadIsFresh = incompleteFullReadIsFresh(cursorValue(WC_COMPLETED_FULL_READ_INCOMPLETE_KEY), syncVersion, Date.now())
  // Orders IMS released or deleted (stock-dirty-orders.ts): all of this connection generation's entries are charged every run, a rotating slice
  // re-read live. Read before the walk, so a release that commits later keeps its entry (every write-back is a compare-and-set on the token).
  const dirtyRows = await loadDirtyOrdersForGuard(database as typeof db, syncVersion)
  const held = await loadWcHeldUnitsByProduct(
    { ...buildWcHeldUnitsDeps(creds, database as typeof db), ...depsOverride },
    completedBound,
    dirtyRows.map((r) => ({ wcOrderId: r.wcOrderId, snapshot: parseDirtySnapshot(r.lines, r.lineStatus), deletedConfirmed: r.deletedConfirmedAt !== null })),
    { stockBaselineMs: baselineMs, skipUnboundedCompletedRead: incompleteReadIsFresh },
  )
  if (held.ok && (held.settledDirtyWcOrderIds.length > 0 || held.refreshedDirty.length > 0 || held.deletedConfirmedDirty.length > 0 || held.deletedFlagClearedDirty.length > 0 || held.byIdAskedDirty.length > 0)) {
    await commitDirtyOrderOutcome(database as typeof db, syncVersion, {
      tokenOf: new Map(dirtyRows.map((r) => [r.wcOrderId, r.token])),
      settled: held.settledDirtyWcOrderIds,
      refreshed: held.refreshedDirty,
      deletedConfirmed: held.deletedConfirmedDirty,
      deletedFlagCleared: held.deletedFlagClearedDirty,
      byIdAsked: held.byIdAskedDirty,
    }).catch(() => false)
  }
  if (held.ok && held.completedHistoryCoveredAtMs !== null) {
    // Proven: completed history older than this walk is settled, so later runs (poll mode has no reconcile cursor) read only what changed since.
    // The write is a compare-and-set under the credential-mutation lock: it is refused when the connection generation moved since this run
    // began, or when a transaction reset began after the walk did (the reset deleted the orders the proof relied on). The read side checks
    // both again, so even a write that slipped past would not be trusted.
    await persistCoveredHistoryBoundary(database, held.completedHistoryCoveredAtMs, syncVersion, baselineMs).catch(() => undefined)
  }
  // THE RETRY THROTTLE: remember an unproven unbounded completed read (so the next pushes do not repeat 100 pages at once) and forget it once a read proves out.
  if (held.ok && held.unboundedReadIncomplete) {
    const value = encodeIncompleteFullReadMarker(Date.now(), syncVersion)
    await database.setting.upsert({ where: { key: WC_COMPLETED_FULL_READ_INCOMPLETE_KEY }, create: { key: WC_COMPLETED_FULL_READ_INCOMPLETE_KEY, value }, update: { value } }).catch(() => undefined)
  } else if (held.ok && held.unboundedReadComplete && cursorValue(WC_COMPLETED_FULL_READ_INCOMPLETE_KEY) !== null) {
    await database.setting.deleteMany({ where: { key: WC_COMPLETED_FULL_READ_INCOMPLETE_KEY } }).catch(() => undefined)
  }
  return held
}

/**
 * The warehouses whose stock the storefront is told about: active and flagged syncToStore. With the switch
 * return_condition_check_enabled on, a quarantine warehouse is left out even if flagged (its stock is not sellable);
 * with it off the query is the one of before.
 */
export async function loadStorefrontStockWarehouses(client: Pick<typeof db, 'warehouse' | 'setting'>): Promise<Array<{ id: string }>> {
  return client.warehouse.findMany({
    where: { syncToStore: true, active: true, ...sellableWarehouseWhere(await readReturnConditionCheckEnabled(client)) },
    select: { id: true },
  })
}

export async function pushStockToWc(options?: PushStockOptions): Promise<StockSyncResult> {
  const enabled = await db.setting.findUnique({ where: { key: 'wc_stock_sync_enabled' } })
  if (enabled?.value !== 'true') {
    // `settingDisabled` lets the queue drain keep the job without spending an attempt: a setting an operator switched off is not a failure of the work.
    return { ...gateRefusalResult('Stock sync is disabled in settings'), settingDisabled: true }
  }
  const scopedProductIds = options?.productIds ? [...new Set(options.productIds)] : null
  // THE PRODUCER SEAM of the stock writer. Every stock push reaches WooCommerce through this function (the queue drain, the
  // daily reconcile, the manual push, a webhook correction), so asking here covers the paths below the enqueue as well. It sits
  // after the setting check on purpose: a push the setting refuses is not one IMS would have written, so it is not a shadow.
  const seam = await wooProducerSeam({
    operation: 'stock',
    subjectType: 'StockPush',
    subjectId: scopedProductIds ? [...scopedProductIds].sort().join(',').slice(0, 400) || '(none)' : '(all products)',
    payload: {
      products: scopedProductIds ? [...scopedProductIds].sort() : 'all',
      forceAll: options?.forceAll === true,
      forceProductIds: [...(options?.forceProductIds ?? [])].sort(),
      source: options?.source ?? null,
    },
    summary: { source: options?.source ?? null, forceAll: options?.forceAll === true, productCount: scopedProductIds ? scopedProductIds.length : null },
  })
  if (!seam.proceed) return shadowedStockResult(seam)
  // STEP W NEEDS THE OWNER'S WORD THAT QOBLEX HAS STOPPED PUSHING STOCK. A push decided LIVE but made while that confirmation is absent (or not read yet) is HELD,
  // not shadowed: nothing is sent, nothing is stamped as pushed, and the next run (or the drain) sends it once the confirmation is recorded. Setting
  // wc_stock_sync_enabled earlier does not bypass it.
  const stockHold = wooDrainHold(undefined, 'stock')
  if (stockHold.held) return heldStockResult(stockHold.queuedNotice)
  // o3d-taro: the back-in-stock date rides this push as product meta, which is its OWN operation of the ownership map ('product.meta':
  // the plugin owns it in P1). Asked only when the setting is on; a shadow switches the date off for this run and leaves the stock push alone.
  const etaSetting = await db.setting.findUnique({ where: { key: WC_BACK_IN_STOCK_DATE_SETTING } })
  let etaEnabled = false
  if (etaSetting?.value === 'true') {
    const etaSeam = await wooProducerSeam({
      operation: 'product.meta',
      subjectType: 'StockPushEtaMeta',
      subjectId: scopedProductIds ? [...scopedProductIds].sort().join(',').slice(0, 400) || '(none)' : '(all products)',
      payload: { metaKey: WC_ETA_DATE_META_KEY, products: scopedProductIds ? [...scopedProductIds].sort() : 'all' },
      summary: { source: options?.source ?? null, productCount: scopedProductIds ? scopedProductIds.length : null },
    })
    etaEnabled = etaSeam.proceed
  }
  const forceProductIds = new Set(options?.forceProductIds ?? [])
  const forceAll = options?.forceAll === true

  // Cross-store safety note:
  //
  // `Product.externalProductId` is a per-product id that is only meaningful
  // against the WooCommerce installation it was resolved from. We do
  // NOT attempt to auto-detect "the store moved" from inside the sync
  // path. Instead, cache invalidation is enforced at the credentials
  // save boundary in `saveWcCredentials` (app/actions/wc-sync.ts) and
  // via the operator-invoked `resetWcProductIdCache` action. Attempts
  // to derive a store identity from mutable catalog data turned out
  // to be both too permissive (normal catalog edits invalidate the
  // whole cache) and too strict (empty or slow endpoints fail-close
  // every run). Explicit rebind is simpler and predictable.
  //
  // The safety net WITHIN this path is still SKU-level preflight
  // validation against live WC products (below), which refuses to
  // persist local success/log state when a cached id now carries a
  // different SKU. Because the outbound WC POST now happens outside
  // the advisory-lock transaction, a credentials rebind can still
  // race between the precheck and the remote write; that trade-off is
  // intentional so slow Woo responses do not pin a DB transaction.

  // Pin this run to a single credentials + settings-version snapshot.
  // Every WC API call below uses `creds`; every externalProductId write is
  // gated on `syncVersion`. A concurrent rebind/reset bumps the
  // version inside the same advisory-locked transaction that wipes
  // the cache, so either (a) we see the new version here and never
  // start, or (b) we start with the old snapshot and the first
  // persist that races the rebind observes the bump and aborts the
  // run — see the concurrency-safety note at the top of this file.
  const { creds, syncVersion } = await snapshotSyncContext()
  if (!creds) {
    return gateRefusalResult('WooCommerce credentials are not configured')
  }

  // Every stock write goes to this one endpoint family on the one store origin (batch and variation batch share the decision).
  const writeRefusal = outboundWriteRefusal({
    connectorName: 'WooCommerce',
    method: 'POST',
    url: `${creds.url.replace(/\/+$/, '')}/wp-json/wc/v3/products/batch`,
  })
  if (writeRefusal) return heldStockResult(new OutboundWriteHeldError(writeRefusal, 0).message)

  const warehouses = await loadStorefrontStockWarehouses(db)
  if (!warehouses.length) {
    return gateRefusalResult('No warehouses flagged syncToStore')
  }

  const whIds = warehouses.map((w) => w.id)
  // d2jd: a scoped VARIABLE parent must expand to ALL its child products. The
  // stockable units are the children, not the non-stockable VARIABLE parent, and
  // this sync treats ANY product with a parent as a Woo variation candidate — so a
  // child may be a VARIANT, KIT or BOM (the candidate filter later drops only
  // VARIABLE/NON_INVENTORY). Without this, scoping just the parent id (e.g. a
  // parent-product edit enqueues only the parent) pushed ZERO child stock until the
  // daily forceAll reconcile. Expanding to the children makes a parent-scoped sync
  // behave as if every child id had been scoped directly.
  const scopedChildRows = scopedProductIds
    ? await db.product.findMany({
        where: { parentId: { in: scopedProductIds } },
        select: { id: true, parentId: true },
      })
    : []
  const scopedChildIds = scopedChildRows.map((row) => row.id)
  // d2jd (force parity): if a VARIABLE parent is FORCED, force its children too.
  // The children are candidates via the expansion above, but the no-change dedupe
  // below would skip an unchanged child — leaving a forced/webhook job at synced=0
  // that shouldRetainJob re-queues until it dead-letters at MAX_ATTEMPTS. On a
  // parent-scoped run no child has its own force entry, so propagate it here.
  for (const row of scopedChildRows) {
    if (row.parentId && forceProductIds.has(row.parentId)) {
      forceProductIds.add(row.id)
    }
  }
  // The scoped set "as if each child were scoped directly": parents + their children.
  // Used for the candidate-product id match.
  const scopedProductAndVariantIds = scopedProductIds
    ? [...new Set([...scopedProductIds, ...scopedChildIds])]
    : null
  // KIT components of the expanded set (parents + children) so a scoped/child KIT has
  // its component stock loaded for availability.
  //
  // NOTE (codex P1): we deliberately do NOT widen the dependent-KIT match (the OR
  // clause below) to the expanded children. Adding a KIT that uses an expanded child
  // as a component would make it a candidate WITHOUT loading that kit's OTHER
  // components' stock, so computeKitAvailability would read them as 0 and could push
  // the kit's Woo stock to 0 on an unrelated parent edit. The dependent-KIT match
  // therefore stays on the originally-scoped ids (unchanged pre-existing behaviour);
  // a kit that only references an expanded child is corrected by the daily forceAll
  // reconcile — the same safety net the rest of this scoped path relies on.
  const scopedComponentIds = scopedProductAndVariantIds
    ? [
        ...new Set(
          (
            await db.productComponent.findMany({
              where: { productId: { in: scopedProductAndVariantIds } },
              select: { componentId: true },
            })
          ).map((row) => row.componentId),
        ),
      ]
    : []
  const scopedStockProductIds = scopedProductAndVariantIds
    ? [...new Set([...scopedProductAndVariantIds, ...scopedComponentIds])]
    : null

  const stockLevels = await db.stockLevel.findMany({
    where: {
      warehouseId: { in: whIds },
      ...(scopedStockProductIds ? { productId: { in: scopedStockProductIds } } : {}),
    },
    select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
  })

  const cogsSetting = await db.setting.findUnique({ where: { key: 'wc_cogs_sync_enabled' } })
  const cogsSyncEnabled = cogsSetting?.value === 'true'

  const physicalProductIds = [...new Set(stockLevels.map((sl) => sl.productId))]
  const rawProducts = await db.product.findMany({
    where: {
      lifecycleStatus: { in: WOO_STOCK_SYNC_PRODUCT_STATUSES },
      sku: { not: '' },
      ...(scopedProductIds
        ? {
            OR: [
              { id: { in: scopedProductAndVariantIds ?? scopedProductIds } },
              {
                type: 'KIT',
                productComponents: { some: { componentId: { in: scopedProductIds } } },
              },
            ],
          }
        : {
            OR: [
              { id: { in: physicalProductIds } },
              { type: 'KIT', productComponents: { some: {} } },
            ],
          }),
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      sku: true,
      type: true,
      lifecycleStatus: true,
      externalProductId: true,
      parent: { select: { sku: true, externalProductId: true } },
      productComponents: {
        select: {
          componentId: true,
          qty: true,
          component: { select: { type: true, lifecycleStatus: true } },
        },
      },
    },
  })
  const allCandidates = rawProducts
    .filter((p): p is CandidateProduct => p.type !== 'VARIABLE' && p.type !== 'NON_INVENTORY')
    // One order for the cursor, whatever collation the database sorts ids with.
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // The window this run pushes. The availability graph below still sees every candidate (a kit's component may sit in another
  // window), only the read-and-push work is bounded.
  const chunkWindow = options?.chunk && forceAll && !scopedProductIds ? options.chunk : null
  const chunkSlice = chunkWindow ? selectChunkWindow(allCandidates, chunkWindow) : null
  const chunkNextCursor = chunkSlice?.nextCursor ?? null
  const products = chunkSlice ? chunkSlice.window : allCandidates
  // A chunked window is handled only if every candidate in it reached a completed outcome. Every way a candidate can fall out
  // (failed SKU lookup, preflight page, mapping that could not be saved or cleared, duplicate external id, kit availability
  // error, failed or rejected push entry, credentials rebound) appends to `result.errors`, so any error withholds `chunk` and
  // the caller retries the window instead of moving past it. A product with no WooCommerce match is not an error.
  const windowHandled = (): boolean => result.errors.every(isPermanentWindowError)
  const chunkOutcome = (): StockSyncResult['chunk'] =>
    chunkWindow ? { nextCursor: chunkNextCursor, totalCandidates: allCandidates.length } : undefined

  // yi4m: a KIT candidate's component may ITSELF be a KIT (nested). computeKitAvailability
  // recurses only when that nested KIT is present in productById; a scoped sync that
  // didn't independently select the nested KIT would otherwise read its availability as
  // 0 and understate the parent. Resolve nested KITs (and deeper nesting) here, for the
  // availability graph ONLY — they are added to productById below but NOT to `products`,
  // so they are not themselves pushed. Unscoped runs already select every KIT.
  const candidateIds = new Set(products.map((p) => p.id))
  const nestedKitById = new Map<string, CandidateProduct>()
  if (scopedProductIds) {
    const kitComponentFrontier = (kits: CandidateProduct[]): string[] =>
      [
        ...new Set(
          kits.flatMap((p) =>
            p.type === 'KIT'
              ? p.productComponents.filter((c) => c.component.type === 'KIT').map((c) => c.componentId)
              : [],
          ),
        ),
      ].filter((id) => !candidateIds.has(id) && !nestedKitById.has(id))
    let frontier = kitComponentFrontier(products)
    while (frontier.length > 0) {
      const fetched = await db.product.findMany({
        where: { id: { in: frontier } },
        select: {
          id: true,
          sku: true,
          type: true,
          lifecycleStatus: true,
          externalProductId: true,
          parent: { select: { sku: true, externalProductId: true } },
          productComponents: {
            select: {
              componentId: true,
              qty: true,
              component: { select: { type: true, lifecycleStatus: true } },
            },
          },
        },
      })
      const fetchedKits = fetched.filter(
        (p): p is CandidateProduct => p.type !== 'VARIABLE' && p.type !== 'NON_INVENTORY',
      )
      for (const kit of fetchedKits) nestedKitById.set(kit.id, kit)
      // Deeper nesting; the candidateIds/nestedKitById filter guarantees termination,
      // even on a KIT cycle (computeKitAvailability separately flags the cycle itself).
      frontier = kitComponentFrontier(fetchedKits)
    }
  }
  // All KITs whose component stock must be loaded for the availability calc: the push
  // candidates plus the nested KITs resolved above.
  const kitsNeedingComponentStock = [...products, ...nestedKitById.values()]

  // bghy: a KIT can be selected because it CONTAINS a scoped product as a component,
  // but the stock fetch above only loaded the scoped ids (+ components of scoped KITs)
  // — NOT that KIT's OTHER components. computeAvailableByProduct reads missing
  // component stock as 0 and would understate (often zero out) the KIT. Load the
  // sibling-component stock for all KIT candidates that wasn't already fetched, so the
  // availability calc has a full basis. Unscoped runs already load everything.
  let stockLevelsForMaps = stockLevels
  // The complete scoped stock id set INCLUDING KIT siblings — passed to the fresh
  // re-fetch (oversell-window clamp) below so it has the same basis; otherwise the
  // min(snapshot, fresh) clamp would re-introduce the under-push (bghy).
  let scopedStockIdsWithSiblings = scopedStockProductIds
  if (scopedStockProductIds) {
    const alreadyFetched = new Set(scopedStockProductIds)
    const missingComponentIds = [
      ...new Set(
        kitsNeedingComponentStock.flatMap((p) =>
          p.type === 'KIT' ? p.productComponents.map((c) => c.componentId) : [],
        ),
      ),
    ].filter((componentId) => !alreadyFetched.has(componentId))
    if (missingComponentIds.length > 0) {
      const siblingStockLevels = await db.stockLevel.findMany({
        where: { warehouseId: { in: whIds }, productId: { in: missingComponentIds } },
        select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
      })
      stockLevelsForMaps = [...stockLevels, ...siblingStockLevels]
      scopedStockIdsWithSiblings = [...scopedStockProductIds, ...missingComponentIds]
    }
  }
  // THE UNRESERVED-ORDER GUARD (WCO-H3). The push below is absolute, so it must not give back units
  // WooCommerce already took off for orders IMS has not reserved. Read them now; if they cannot be read,
  // push nothing (see stock-held-orders.ts for why that is the only safe answer).
  const held = await resolveWcHeldUnits(db, creds, syncVersion)
  if (!held.ok) {
    const result: StockSyncResult = {
      synced: 0, skipped: 0, errors: [`Stock push skipped: ${held.reason}. WooCommerce stock was left as it is, because an absolute push could erase the decrement of an order IMS cannot see.`],
      candidates: 0, matched: 0, unmatched: 0, pushed: false,
      message: `Stock push skipped — ${held.reason}`, unmatchedSkuSample: [],
    }
    await recordAttempt()
    await logActivity({
      entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
      description: `Stock sync skipped: could not verify WooCommerce orders that hold stock (${held.reason})`,
    })
    return result
  }
  const heldByProduct = held.heldByProduct
  // ACCEPTED RACE (inter-system, documented, not fixed): an order WooCommerce takes AFTER the read above and BEFORE this run's
  // write has been decremented by the store but is in neither the read nor IMS, so that one write can still give its units
  // back. The window is one push run; the next push (or the daily forceAll reconcile) sees the order and corrects it.
  const { stockByProduct, stockByProductWarehouse, exactProducts } = buildStockMaps(stockLevelsForMaps, heldByProduct, await loadLocationBuffers(whIds, scopedStockIdsWithSiblings))

  const result: StockSyncResult = {
    synced: 0, skipped: 0, errors: [],
    candidates: products.length, matched: 0, unmatched: 0,
    pushed: false, message: '', unmatchedSkuSample: [],
  }
  // yi4m: include nested KITs so computeKitAvailability can recurse into them; they are
  // lookup-only here (not in `products`, so not pushed).
  const productById = new Map(
    [...allCandidates, ...nestedKitById.values()].map((product) => [product.id, product]),
  )
  const availableByProduct = computeAvailableByProduct(
    products,
    whIds,
    stockByProduct,
    stockByProductWarehouse,
    productById,
    result.errors,
    exactProducts,
    await nonInventoryPartsHoldKits(),
  )

  const previousStates = await db.stockSyncState.findMany({
    where: {
      connector: WC_STOCK_SYNC_CONNECTOR,
      productId: { in: products.map((product) => product.id) },
    },
    select: { productId: true, lastPushedQty: true, lastPushedRemoteId: true, lastPushedEtaDate: true },
  })
  const previousStateByProductId = new Map(
    previousStates.map((state) => [state.productId, state]),
  )

  if (products.length === 0) {
    result.message = 'No stocked products with SKUs to sync'
    result.chunk = chunkOutcome()
    await recordAttempt()
    return result
  }

  // Local mutable view — tracks which products have a usable externalProductId
  // for this run. Only populated after successful persistence or pre-existing
  // DB value; further pruned by preflight validation.
  //
  // externalProductId is stored as BIGINT (Prisma BigInt) to cover WC/WordPress
  // post ids beyond the signed-32-bit range. WC REST responses return the
  // id as a JS `number`, and Number.MAX_SAFE_INTEGER (2^53-1) is well above
  // any realistic WC post id, so we downcast to `number` at the Prisma read
  // boundary and keep the rest of the sync pipeline in `number` for easy
  // JSON serialization, Map keying, and comparison with the WC response.
  const effectiveTargets = new Map<string, EffectiveTarget>()
  for (const p of products) {
    if (p.externalProductId == null) continue
    if (!isVariationCandidate(p)) {
      effectiveTargets.set(p.id, { externalId: Number(p.externalProductId) })
    } else if (p.parent?.externalProductId != null) {
      // Variant with a cached id AND a cached parent id: trust the cache (with
      // its parent WC id) instead of re-resolving it live every run — the
      // preflight below validates it against /products/{parent}/variations and
      // clears+re-resolves-next-run any stale id, exactly like simple products.
      // This avoids one live SKU lookup per variant (the slow "Preparing" phase).
      effectiveTargets.set(p.id, {
        externalId: Number(p.externalProductId),
        parentWcId: Number(p.parent.externalProductId),
      })
    }
  }

  // -------- SKU resolution for products without a usable cached mapping --------
  // (uncached simple products, plus variants missing their own or their parent's
  // cached id). Everything already seeded above skips the live lookup.
  const needsResolution = products.filter((p) => !effectiveTargets.has(p.id))
  const unmatchedSkus: string[] = []

  // Set to `true` by any caller that observes a version bump and wants
  // the remaining sync phases to bail out without touching the DB or
  // WooCommerce again. A local flag (rather than throwing) keeps the
  // existing partial-result/error plumbing — recordAttempt, activity
  // log, unmatched counts — all intact for the operator-facing report.
  let versionBumpedMidRun = false

  // SKUs of variants whose parent was skipped this pass: reported, neither errors nor unmatched.
  const skippedParentSkus = new Set<string>()
  if (needsResolution.length > 0) {
    await options?.onProgress?.({ phase: 'resolving', processed: 0, synced: 0, total: needsResolution.length })
    const { resolved, errors: lookupErrors, totalAttempts, failedAttempts, skippedParents } =
      await resolveSkusInParallel(needsResolution, creds)

    // If every single lookup call failed, treat as a WC outage — bail hard.
    if (totalAttempts > 0 && failedAttempts === totalAttempts) {
      result.errors.push(
        ...lookupErrors.map((e) => `lookup failure for SKU ${e.sku}: ${e.error}`),
      )
      result.message = `WooCommerce API unreachable — all ${totalAttempts} SKU lookups failed`
      await recordAttempt()
      await logActivity({
        entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'ERROR',
        description: `Stock sync aborted: all ${totalAttempts} WC SKU lookups failed (likely outage or auth failure)`,
        metadata: {
          totalAttempts,
          failedAttempts,
          sampleErrors: lookupErrors.slice(0, 5),
        },
      })
      return result
    }

    // o3d-hqvrp.104: a parent whose variation list cannot be read (over the cap, or a page that keeps failing) is skipped for this pass. It is
    // reported, but is not a window error: otherwise one such parent would hold the daily reconcile at its window for ever.
    for (const sku of skippedParents.flatMap((parent) => parent.skus)) skippedParentSkus.add(sku)
    if (skippedParents.length > 0) {
      result.skippedParents = skippedParents.map((parent) => `${parent.parentSku} (${parent.skus.length} variant(s)): ${parent.reason}`)
      await logActivity({
        entityType: 'SYNC', action: 'stock_sync_parent_skipped', tag: 'sync', level: 'WARNING',
        description: `Stock sync skipped ${skippedParents.length} variable parent(s) this pass because their variation list could not be read completely; their variants were not pushed`,
        metadata: { parents: result.skippedParents.slice(0, 10) },
      })
    }

    // Partial failures: record as errors, leave those SKUs out of matched/unmatched counting.
    const failedLookupSkus = new Set([...lookupErrors.map((e) => e.sku), ...skippedParentSkus])
    for (const err of lookupErrors) {
      result.errors.push(`lookup failure for SKU ${err.sku}: ${err.error}`)
    }

    for (const p of needsResolution) {
      if (failedLookupSkus.has(p.sku)) continue
      const target = resolved.get(p.sku)
      if (target == null) {
        unmatchedSkus.push(p.sku)
        continue
      }
      // Persist first. Only enable the mapping for this run if the write
      // succeeded — otherwise a unique-constraint collision would let two
      // IMS products push to the same WC product.
      //
      // The persist is guarded by `persistMappingIfVersionMatches`:
      // the externalProductId write lives in a transaction that takes the
      // shared advisory lock and re-checks `wc_settings_version`. If
      // an operator has rebound credentials or reset the cache since
      // this sync started, the write refuses and we stop resolving
      // further products — anything we'd write would target a store
      // we're no longer connected to.
      const outcome = await persistMappingIfVersionMatches(p.id, target.externalId, syncVersion)
      if (outcome.ok) {
        effectiveTargets.set(p.id, target)
      } else if (outcome.reason === 'version_changed') {
        versionBumpedMidRun = true
        result.errors.push(
          `WooCommerce credentials were rebound while resolving SKUs — aborted before persisting ${p.sku} (IMS ${p.id}) to avoid writing an old-store id`,
        )
        break
      } else if (outcome.reason === 'mapping_changed') {
        // o3d-fsi: the product import (or another resolver) claimed this row while we were
        // resolving it. Their mapping is the newer truth, so leave it alone. Not an error —
        // this run simply does not use a target it no longer owns.
        result.errors.push(
          `WooCommerce mapping for ${p.sku} (IMS ${p.id}) was claimed by another sync while resolving it; left as-is`,
        )
      } else if (outcome.reason === 'collision') {
        result.errors.push(
          `externalProductId collision: could not persist ${target.externalId} for IMS product ${p.id} (SKU ${p.sku}): ${outcome.error}`,
        )
      } else {
        // A transient failure (timeout, connection, deadlock): its own message, so it holds the reconcile window and is retried.
        result.errors.push(
          `mapping persist failed: could not persist ${target.externalId} for IMS product ${p.id} (SKU ${p.sku}): ${outcome.error}`,
        )
      }
    }
    result.unmatchedSkuSample = unmatchedSkus.slice(0, 10)
  }

  if (versionBumpedMidRun) {
    result.message =
      'Stock sync aborted: WooCommerce credentials changed mid-run (cache was reset)'
    await recordAttempt()
    await logActivity({
      entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
      description:
        'Stock sync aborted: WooCommerce credentials rebound or cache reset mid-run',
      metadata: { expectedVersion: syncVersion, errors: result.errors.slice(0, 5) },
    })
    return result
  }

  // -------- In-memory collision dedupe --------
  const externalIdUsers = new Map<number, string[]>()
  for (const [pid, target] of effectiveTargets) {
    const list = externalIdUsers.get(target.externalId) ?? []
    list.push(pid)
    externalIdUsers.set(target.externalId, list)
  }
  for (const [externalId, pids] of externalIdUsers) {
    if (pids.length > 1) {
      result.errors.push(
        `externalProductId ${externalId} is mapped to ${pids.length} IMS products (${pids.join(', ')}); skipping all to avoid overwrite`,
      )
      for (const pid of pids) effectiveTargets.delete(pid)
    }
  }

  // -------- Preflight: validate cached ids against live WC catalog --------
  const skuByProduct = new Map(products.map((p) => [p.id, p.sku]))
  if (effectiveTargets.size > 0) {
    await options?.onProgress?.({ phase: 'verifying', processed: 0, synced: 0, total: effectiveTargets.size })
    const { verifiedByProductId, checkedProductIds, outageDetected, preflightErrors } =
      await preflightEffectiveTargets(products, effectiveTargets, creds)

    if (outageDetected) {
      result.errors.push(...preflightErrors.map((e) => `preflight failure: ${e}`))
      result.message = 'WooCommerce API unreachable during preflight — aborted before push'
      await recordAttempt()
      await logActivity({
        entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'ERROR',
        description: 'Stock sync aborted: WooCommerce preflight API call failed',
        metadata: { preflightErrors: preflightErrors.slice(0, 5) },
      })
      return result
    }

    // Record non-fatal preflight errors so operators can see them.
    for (const msg of preflightErrors) {
      result.errors.push(`preflight warning: ${msg}`)
    }

    // Drop any product whose cached id is either absent from the preflight
    // response (deleted in WC) or returns a different SKU (id reuse / drift).
    //
    // CRITICAL: only invalidate when the id was actually checked (i.e. its
    // preflight page returned successfully). An id missing from `verified`
    // because its page errored out is *unknown*, not *deleted*, and must
    // NOT be cleared — otherwise a single transient transport failure can
    // wipe every externalProductId on that page.
    for (const [pid, target] of [...effectiveTargets.entries()]) {
      const expectedSku = skuByProduct.get(pid)
      const externalId = target.externalId
      const actualSku = verifiedByProductId.get(pid)

      if (actualSku === undefined) {
        if (checkedProductIds.has(pid)) {
          const invalidation = await invalidateMappingIfVersionMatches(
            { productId: pid, sku: expectedSku ?? '', externalId },
            syncVersion,
            `WC product ${externalId} not found in preflight response (likely deleted)`,
          )
          if (invalidation.status === 'cleared') {
            result.skipped++
            result.errors.push(
              `Stale WC mapping for SKU ${expectedSku ?? ''} (IMS ${pid}, WC ${externalId}): ${invalidation.log.reason} — cleared for re-resolution`,
            )
            await logActivity({
              entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
              description: `Cleared stale WooCommerce mapping for SKU ${invalidation.log.sku}`,
              metadata: {
                productId: invalidation.log.productId,
                externalId: invalidation.log.externalId,
                reason: invalidation.log.reason,
              },
            })
          } else if (invalidation.status === 'version_changed') {
            versionBumpedMidRun = true
            result.errors.push(
              `WooCommerce credentials were rebound while invalidating stale mapping for SKU ${expectedSku ?? ''} (IMS ${pid}, WC ${externalId}); preserved current mapping`,
            )
          } else if (invalidation.status === 'mapping_changed') {
            result.skipped++
            result.errors.push(
              `Stale WC mapping for SKU ${expectedSku ?? ''} (IMS ${pid}, WC ${externalId}) was not cleared because the product now points at WC ${invalidation.currentWcId == null ? 'null' : String(invalidation.currentWcId)} in the database`,
            )
          } else {
            result.errors.push(`Failed to clear stale externalProductId for ${pid}: ${invalidation.error}`)
          }
        } else {
          // Page containing this id failed preflight — we don't know the
          // current state. Skip for this run but keep the cached mapping
          // so the next run can re-verify without permanent data loss.
          result.errors.push(
            `preflight incomplete for IMS ${pid} (SKU ${expectedSku ?? '?'}, WC ${externalId}): page fetch failed, mapping preserved for next run`,
          )
        }
        effectiveTargets.delete(pid)
        if (versionBumpedMidRun) break
        continue
      }
      if (expectedSku && actualSku !== expectedSku) {
        const invalidation = await invalidateMappingIfVersionMatches(
          { productId: pid, sku: expectedSku, externalId },
          syncVersion,
          `preflight: WC id ${externalId} now has SKU "${actualSku}" (expected "${expectedSku}")`,
        )
        if (invalidation.status === 'cleared') {
          result.skipped++
          result.errors.push(
            `Stale WC mapping for SKU ${expectedSku} (IMS ${pid}, WC ${externalId}): ${invalidation.log.reason} — cleared for re-resolution`,
          )
          await logActivity({
            entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
            description: `Cleared stale WooCommerce mapping for SKU ${invalidation.log.sku}`,
            metadata: {
              productId: invalidation.log.productId,
              externalId: invalidation.log.externalId,
              reason: invalidation.log.reason,
            },
          })
        } else if (invalidation.status === 'version_changed') {
          versionBumpedMidRun = true
          result.errors.push(
            `WooCommerce credentials were rebound while invalidating stale mapping for SKU ${expectedSku} (IMS ${pid}, WC ${externalId}); preserved current mapping`,
          )
        } else if (invalidation.status === 'mapping_changed') {
          result.skipped++
          result.errors.push(
            `Stale WC mapping for SKU ${expectedSku} (IMS ${pid}, WC ${externalId}) was not cleared because the product now points at WC ${invalidation.currentWcId == null ? 'null' : String(invalidation.currentWcId)} in the database`,
          )
        } else {
          result.errors.push(`Failed to clear stale externalProductId for ${pid}: ${invalidation.error}`)
        }
        effectiveTargets.delete(pid)
        if (versionBumpedMidRun) break
      }
    }
  }

  // -------- Count matched/unmatched from final effective state --------
  for (const p of products) {
    if (effectiveTargets.has(p.id)) result.matched++
    else if (!skippedParentSkus.has(p.sku) && !result.errors.some((msg) => msg.includes(`SKU ${p.sku}`))) {
      // Only count as "unmatched" if there wasn't a lookup/drift error for this SKU.
      // Those are counted as errors, not catalog mismatches.
      result.unmatched++
    }
  }

  // -------- COGS gathering --------
  const cogsByProduct = new Map<string, number>()
  if (cogsSyncEnabled) {
    // rryh: push the WEIGHTED-AVERAGE remaining unit cost across ALL open FIFO
    // layers, not just the oldest layer's cost. The oldest-only value made the
    // store COGS jump each time the oldest layer was exhausted and ignored newer
    // layers' cost. Accumulate in Decimal to avoid sub-penny float drift.
    const cogsProductIds = products.filter((p) => effectiveTargets.has(p.id)).map((p) => p.id)
    if (cogsProductIds.length > 0) {
      const layers = await db.costLayer.findMany({
        where: { productId: { in: cogsProductIds }, remainingQty: { gt: 0 } },
        select: { productId: true, remainingQty: true, unitCostBase: true },
      })
      const agg = new Map<string, { qty: Prisma.Decimal; cost: Prisma.Decimal }>()
      for (const l of layers) {
        const cur = agg.get(l.productId) ?? { qty: toDecimal(0), cost: toDecimal(0) }
        const q = toDecimal(l.remainingQty)
        cur.qty = cur.qty.add(q)
        cur.cost = cur.cost.add(q.mul(toDecimal(l.unitCostBase)))
        agg.set(l.productId, cur)
      }
      for (const [pid, { qty, cost }] of agg) {
        if (qty.gt(0)) cogsByProduct.set(pid, cost.div(qty).toNumber())
      }
    }
  }

  // 1qsb stale-snapshot oversell guard. The availability snapshot above was taken
  // before SKU resolution and the WooCommerce preflight network round-trips, so a
  // shipment/allocation may have dropped stock since. Re-read current stock now and
  // drive the push qty from min(snapshot, fresh) — i.e. CLAMP DOWN ONLY, the per-run
  // qty can only fall, never rise above what the snapshot saw. This MUST feed the
  // build loop (not a post-filter pass): the unchanged-product dedupe below compares
  // the payload qty against lastPushedQty, so a product whose stock dropped has to be
  // re-valued BEFORE that comparison or it would be skipped and left stale-high at
  // WooCommerce (the exact oversell scenario this guards). A stale-LOW value is
  // harmless and self-corrects on the next per-event push / daily forceAll reconcile.
  const freshAvailableByProduct = await computeFreshAvailableByProduct(
    products,
    productById,
    whIds,
    // bghy: include KIT siblings so the fresh re-fetch has the same basis as the
    // snapshot — otherwise the min(snapshot, fresh) clamp re-zeros the KIT.
    scopedStockIdsWithSiblings,
    heldByProduct,
  )

  if (held.incomplete) {
    result.errors.push(`Stock push limited to forced-zero products: the WooCommerce orders that hold stock could not be proven fully read (${held.incompleteReasons.join('; ')}), so no other quantity can be proven safe. The next run retries.`)
  }
  if (held.blockedProductIds.size > 0) {
    result.errors.push(`Stock push skipped ${held.blockedProductIds.size} product(s): an on-hold/processing WooCommerce order names a variation IMS cannot resolve, so their stock cannot be proven safe.`)
  }

  // -------- Back-in-stock dates (o3d-taro; only with the setting on) --------
  // Only a simple stockable product at zero pushed availability can carry a date, and only committed, dated, not-late supply produces one.
  const stockQuantityFor = (product: CandidateProduct): number => resolvePushStockQuantity(
    availableByProduct.get(product.id) ?? 0,
    freshAvailableByProduct.get(product.id) ?? 0,
    shouldForceWooZeroStock(product.lifecycleStatus),
  )
  let etaDateByProduct = new Map<string, string>()
  if (etaEnabled) {
    const zeroIds = products
      .filter((product) => effectiveTargets.has(product.id)
        && (product.type === 'SIMPLE' || product.type === 'VARIANT')
        && !shouldForceWooZeroStock(product.lifecycleStatus)
        && stockQuantityFor(product) <= 0)
      .map((product) => product.id)
    etaDateByProduct = await loadBackInStockDates(zeroIds)
  }
  const unchangedEta = (entry: PushEntry, prev: { lastPushedEtaDate: string | null } | undefined): boolean =>
    entry.etaDate === undefined || (prev?.lastPushedEtaDate ?? '') === entry.etaDate

  // -------- Build push entries --------
  const pushEntries: PushEntry[] = []
  const variantPushEntries: VariantPushEntry[] = []
  for (const product of products) {
    const target = effectiveTargets.get(product.id)
    if (target == null) {
      if (!result.errors.some((m) => m.includes(product.id))) result.skipped++
      continue
    }
    // Only a forced zero is safe when the held-order picture is incomplete (0 can never oversell).
    if (
      (held.incomplete || held.blockedProductIds.has(product.id))
      && !shouldForceWooZeroStock(product.lifecycleStatus)
    ) {
      result.skipped++
      continue
    }
    const stockQuantity = stockQuantityFor(product)
    const payload: PushEntry['payload'] = {
      id: target.externalId,
      stock_quantity: stockQuantity,
      manage_stock: true,
    }
    const cogs = cogsByProduct.get(product.id)
    if (cogs !== undefined) {
      payload.cost_of_goods_sold = { values: [{ defined_value: cogs.toFixed(2) }] }
    }
    let etaDate: string | undefined
    if (etaEnabled) {
      // '' = no date (stock returned, supply gone, undated or late). The meta is written when it has a value or when it clears a value we pushed before.
      etaDate = (stockQuantity <= 0 ? etaDateByProduct.get(product.id) : undefined) ?? ''
      if (etaDate !== '' || (previousStateByProductId.get(product.id)?.lastPushedEtaDate ?? '') !== '') {
        payload.meta_data = [{ key: WC_ETA_DATE_META_KEY, value: etaDate }]
      }
    }
    if (isVariationCandidate(product) && target.parentWcId != null) {
      const entry: VariantPushEntry = {
        productId: product.id,
        sku: product.sku,
        externalId: target.externalId,
        parentWcId: target.parentWcId,
        payload,
        ...(etaDate !== undefined ? { etaDate } : {}),
      }
      const prev = previousStateByProductId.get(product.id)
      if (
        !forceAll
        && !forceProductIds.has(product.id)
        && prev?.lastPushedQty === entry.payload.stock_quantity
        && prev.lastPushedRemoteId != null
        && prev.lastPushedRemoteId === String(entry.externalId)
        && unchangedEta(entry, prev)
      ) {
        continue
      }
      variantPushEntries.push(entry)
    } else {
      const entry: PushEntry = { productId: product.id, sku: product.sku, externalId: target.externalId, payload, ...(etaDate !== undefined ? { etaDate } : {}) }
      const prev = previousStateByProductId.get(product.id)
      if (
        !forceAll
        && !forceProductIds.has(product.id)
        && prev?.lastPushedQty === entry.payload.stock_quantity
        && prev.lastPushedRemoteId != null
        && prev.lastPushedRemoteId === String(entry.externalId)
        && unchangedEta(entry, prev)
      ) {
        continue
      }
      pushEntries.push(entry)
    }
  }

  if (pushEntries.length === 0 && variantPushEntries.length === 0) {
    const reason = result.errors.length > 0
      ? 'errors during preflight/resolution'
      : 'no changed WooCommerce-matched products'
    result.message = `0 synced — ${reason}`
    if (windowHandled()) result.chunk = chunkOutcome()
    await recordAttempt()
    await logActivity({
      entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
      description: `Stock sync pushed nothing (candidates=${result.candidates}, matched=${result.matched}, unmatched=${result.unmatched}, errors=${result.errors.length})`,
      metadata: {
        candidates: result.candidates,
        matched: result.matched,
        unmatched: result.unmatched,
        unmatchedSkuSample: result.unmatchedSkuSample,
        errors: result.errors.slice(0, 10),
      },
    })
    return result
  }

  // -------- Push in batches of 100 --------
  // One batch failing (transport / 5xx / throw) must not abort the whole
  // run: report the error, skip the batch, move on.
  //
  // Between batches we re-check `wc_settings_version` against our
  // run snapshot. If an operator has rebound credentials or reset the
  // cache since the snapshot, every already-submitted POST in this
  // run was sent to the *old* store using the old credentials (which
  // is harmless — it updates stock on the store those ids actually
  // belong to), but continuing would keep pushing to the old store
  // after the operator explicitly disconnected it. Break out and
  // surface the abort instead.
  const clampCtx: BatchClampContext = { productById, whIds, heldByProduct, etaEnabled, previousStateByProductId }
  await options?.onProgress?.({ phase: 'pushing', processed: 0, synced: 0, total: pushEntries.length })
  for (let i = 0; i < pushEntries.length; i += WC_BATCH_SIZE) {
    const batch = pushEntries.slice(i, i + WC_BATCH_SIZE)
    const batchOutcome = await withStockPushLock(async () => {
      await clampBatchToCurrentStock(batch, clampCtx)
      return pushBatchWithFence(batch, creds, syncVersion)
    })
    if (batchOutcome.status === 'version_changed') {
      const remaining = pushEntries.length - i
      const abortNotice = `WooCommerce credentials were rebound mid-run — aborted ${remaining} remaining push(es) to avoid pushing to a disconnected store`
      result.errors.push(abortNotice)
      result.abortedRemaining = (result.abortedRemaining ?? 0) + remaining
      result.abortNotice = abortNotice
      await logActivity({
        entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
        description: `Stock sync aborted mid-push: WC settings version changed (${syncVersion} → ${batchOutcome.currentVersion})`,
        metadata: { remaining, pushedBeforeAbort: result.synced },
      })
      versionBumpedMidRun = true
      break
    }

    if (batchOutcome.status === 'batch_error') {
      result.errors.push(`batch push ${i / WC_BATCH_SIZE + 1}: ${batchOutcome.error}`)
      continue
    }

    if (batchOutcome.outcome.successEntries.length > 0) result.pushed = true
    result.synced += batchOutcome.outcome.successEntries.length
    result.skipped += batchOutcome.outcome.skipped
    result.errors.push(...batchOutcome.outcome.errors)
    await options?.onProgress?.({
      phase: 'pushing',
      processed: Math.min(i + WC_BATCH_SIZE, pushEntries.length),
      synced: result.synced,
      total: pushEntries.length,
    })

    for (const invalidation of batchOutcome.outcome.invalidations) {
      await logActivity({
        entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
        description: `Cleared stale WooCommerce mapping for SKU ${invalidation.sku}`,
        metadata: {
          productId: invalidation.productId,
          externalId: invalidation.externalId,
          reason: invalidation.reason,
        },
      })
    }
  }

  if (!versionBumpedMidRun) {
    const byParent = new Map<number, VariantPushEntry[]>()
    for (const entry of variantPushEntries) {
      const list = byParent.get(entry.parentWcId) ?? []
      list.push(entry)
      byParent.set(entry.parentWcId, list)
    }

    let processedVariantEntries = 0
    for (const group of byParent.values()) {
      for (let i = 0; i < group.length; i += WC_VARIATION_BATCH_SIZE) {
        const batch = group.slice(i, i + WC_VARIATION_BATCH_SIZE)
        const outcome = await withStockPushLock(async () => {
          await clampBatchToCurrentStock(batch, clampCtx)
          return pushVariantBatchWithFence(batch, creds, syncVersion)
        })
        if (outcome.status === 'version_changed') {
          const remaining = variantPushEntries.length - processedVariantEntries
          const abortNotice = `WooCommerce credentials were rebound mid-run — aborted ${remaining} remaining variation push(es) to avoid pushing to a disconnected store`
          result.errors.push(abortNotice)
          result.abortedRemaining = (result.abortedRemaining ?? 0) + remaining
          result.abortNotice = result.abortNotice ? `${result.abortNotice}; ${abortNotice}` : abortNotice
          await logActivity({
            entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
            description: `Stock sync aborted mid-variation-push: WC settings version changed (${syncVersion} → ${outcome.currentVersion})`,
            metadata: { remaining, pushedBeforeAbort: result.synced },
          })
          versionBumpedMidRun = true
          break
        }
        if (outcome.status === 'push_error') {
          result.errors.push(`variation batch push ${batch[0]?.parentWcId ?? 'unknown'}: ${outcome.error}`)
          processedVariantEntries += batch.length
          continue
        }

        if (outcome.outcome.successEntries.length > 0) result.pushed = true
        result.synced += outcome.outcome.successEntries.length
        result.skipped += outcome.outcome.skipped
        result.errors.push(...outcome.outcome.errors)

        for (const invalidation of outcome.outcome.invalidations) {
          await logActivity({
            entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'WARNING',
            description: `Cleared stale WooCommerce mapping for SKU ${invalidation.sku}`,
            metadata: {
              productId: invalidation.productId,
              externalId: invalidation.externalId,
              reason: invalidation.reason,
            },
          })
        }
        processedVariantEntries += batch.length
      }
      if (versionBumpedMidRun) break
    }
  }

  await recordAttempt()

  if (result.pushed) {
    const now = new Date().toISOString()
    await db.setting.upsert({
      where: { key: 'last_wc_stock_sync_at' },
      create: { key: 'last_wc_stock_sync_at', value: now },
      update: { value: now },
    })
    await logActivity({
      entityType: 'SYNC', action: 'stock_sync', tag: 'sync', level: 'INFO',
      description: `Pushed stock levels to WC: ${result.synced} products updated`,
      metadata: {
        matched: result.matched,
        unmatched: result.unmatched,
        errors: result.errors.length,
      },
    })
  }

  result.message = result.unmatched > 0
    ? `${result.synced} synced, ${result.unmatched} unmatched in WooCommerce`
    : `${result.synced} synced`
  // A window cut short by a credentials rebind is not handled: the caller must retry it, not move on.
  if (windowHandled()) result.chunk = chunkOutcome()

  return result
}

/**
 * Fetch live WC products for a set of cached ids and build a verified
 * id→SKU map. Uses `include=<csv>&per_page=100` which is exactly one
 * request per 100 ids — vastly cheaper than per-SKU lookups.
 *
 * Returns:
 *   - verified: Map<externalId, currentSku> for every id WC returned in a
 *     successfully-fetched page
 *   - checkedIds: set of ids whose page actually completed successfully.
 *     The caller MUST use this to distinguish "id missing because WC
 *     deleted it" (in `checkedIds` but not in `verified`) from "id
 *     unverified because the page fetch failed" (not in `checkedIds`).
 *     Without this, a single transient transport error would invalidate
 *     every cached mapping on the failing page.
 *   - outageDetected: true if every page call failed (bail out)
 *   - preflightErrors: transport/auth errors, one per failing page
 */
async function preflightCachedIds(
  ids: number[],
  creds: ConnectorCredentials,
): Promise<{
  verified: Map<number, string>
  checkedIds: Set<number>
  outageDetected: boolean
  preflightErrors: string[]
  attempts: number
  failedAttempts: number
}> {
  const verified = new Map<number, string>()
  const checkedIds = new Set<number>()
  const preflightErrors: string[] = []
  let pages = 0
  let failedPages = 0

  for (let i = 0; i < ids.length; i += PREFLIGHT_PAGE_SIZE) {
    pages++
    const page = ids.slice(i, i + PREFLIGHT_PAGE_SIZE)
    const { data, error } = await safeWcFetch('/products', {
      include: page.join(','),
      per_page: String(PREFLIGHT_PAGE_SIZE),
    }, creds)
    if (error) {
      failedPages++
      preflightErrors.push(`${error} (${page.length} ids in page)`)
      continue
    }
    // Page completed — these ids are authoritatively verifiable.
    for (const id of page) checkedIds.add(id)
    const list = Array.isArray(data) ? (data as WcFullProduct[]) : []
    for (const wcProduct of list) {
      if (wcProduct && typeof wcProduct.id === 'number' && typeof wcProduct.sku === 'string') {
        verified.set(wcProduct.id, wcProduct.sku)
      }
    }
  }

  return {
    verified,
    checkedIds,
    outageDetected: pages > 0 && failedPages === pages,
    preflightErrors,
    attempts: pages,
    failedAttempts: failedPages,
  }
}

// WooCommerce REST error codes that positively prove the id no longer
// points to a real product. Anything outside this set (validation errors,
// plugin rejections, permission errors, etc.) is a sync failure, NOT drift —
// clearing `externalProductId` in those cases would destroy valid local state for
// an unrelated transient problem.
//
// `woocommerce_rest_cannot_view` is deliberately NOT in this list: it is
// returned for permission/visibility problems (auth regression, temporary
// capability change, admin unpublishing) as well as missing resources, so
// treating it as drift would null out valid mappings under an auth outage.
const WC_NOT_FOUND_ERROR_CODES = new Set([
  'woocommerce_rest_product_invalid_id',
  'woocommerce_rest_invalid_id',
  'woocommerce_rest_shop_order_invalid_id',
  'rest_post_invalid_id',
])

/**
 * Inspect the WC batch update response and reconcile drift. This runs
 * AFTER preflight, so it's a secondary safety net for the (very small)
 * window where a product could be mutated between preflight and push.
 *
 * Invalidation is gated on *positive* proof of drift:
 *   1. The returned SKU differs from the one we pushed for this id, or
 *   2. WC returned an explicit "not found / invalid id" error code.
 *
 * Anything else — missing items, generic errors, validation failures,
 * plugin-level rejections — is reported as a push failure but leaves the
 * cached mapping intact so the next run can retry against the same id.
 */
async function reconcileBatchResponse(
  tx: Prisma.TransactionClient,
  batch: PushEntry[],
  data: unknown,
): Promise<BatchReconcileOutcome> {
  const byId = new Map<number, WcBatchUpdateItem>()
  if (data && typeof data === 'object' && 'update' in data) {
    const items = (data as { update?: unknown }).update
    if (Array.isArray(items)) {
      for (const raw of items as WcBatchUpdateItem[]) {
        if (raw && typeof raw === 'object' && typeof raw.id === 'number') {
          byId.set(raw.id, raw)
        }
      }
    }
  }

  const successful: PushEntry[] = []
  const errors: string[] = []
  const invalidations: MappingInvalidationLog[] = []
  let skipped = 0

  for (const entry of batch) {
    const item = byId.get(entry.externalId)

    // Missing from response: batch APIs very occasionally drop items on
    // partial failures / plugin interference. Report as a push failure but
    // keep the cached mapping — we don't know it's stale.
    if (!item) {
      errors.push(
        `Push failed for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}): item missing from batch response (mapping preserved)`,
      )
      skipped++
      continue
    }

    // Per-item error. Only treat "invalid id / not found" as drift; every
    // other error is a push failure (validation, auth, plugin rejection, …)
    // and must NOT clear the cached mapping.
    if (item.error) {
      const code = item.error.code ?? ''
      if (WC_NOT_FOUND_ERROR_CODES.has(code)) {
        const invalidation = await invalidateMappingInLockedTx(
          tx,
          entry,
          `WC returned "${code}" for id ${entry.externalId} — product no longer exists`,
        )
        if (invalidation.status === 'cleared') {
          invalidations.push(invalidation.log)
          errors.push(
            `Stale WC mapping for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}): ${invalidation.log.reason} — cleared for re-resolution`,
          )
        } else {
          errors.push(
            `Stale WC mapping for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}) was not cleared because the product now points at WC ${invalidation.currentWcId == null ? 'null' : String(invalidation.currentWcId)} in the database`,
          )
        }
        skipped++
      } else {
        errors.push(
          `Push failed for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}): ${scrubString(String(item.error.message ?? code ?? 'unknown error'))} (mapping preserved)`,
        )
        skipped++
      }
      continue
    }

    // Positive proof of drift: the response came back clean but the SKU on
    // that id is now different from what we pushed.
    if (typeof item.sku === 'string' && item.sku !== '' && item.sku !== entry.sku) {
      const invalidation = await invalidateMappingInLockedTx(
        tx,
        entry,
        `post-push drift: WC id ${entry.externalId} now maps to SKU "${item.sku}" (expected "${entry.sku}")`,
      )
      if (invalidation.status === 'cleared') {
        invalidations.push(invalidation.log)
        errors.push(
          `Stale WC mapping for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}): ${invalidation.log.reason} — cleared for re-resolution`,
        )
      } else {
        errors.push(
          `Stale WC mapping for SKU ${entry.sku} (IMS ${entry.productId}, WC ${entry.externalId}) was not cleared because the product now points at WC ${invalidation.currentWcId == null ? 'null' : String(invalidation.currentWcId)} in the database`,
        )
      }
      skipped++
      continue
    }

    successful.push(entry)
  }

  return { successEntries: successful, skipped, errors, invalidations }
}

async function recordAttempt() {
  const now = new Date().toISOString()
  await db.setting.upsert({
    where: { key: 'last_wc_stock_sync_attempt_at' },
    create: { key: 'last_wc_stock_sync_attempt_at', value: now },
    update: { value: now },
  })
}

export type StockLevelSnapshotRow = {
  productId: string
  warehouseId: string
  quantity: Prisma.Decimal | number
  reservedQty: Prisma.Decimal | number
}

/**
 * Build the per-product and per-(product,warehouse) available-stock maps from a
 * stockLevel snapshot. `available = max(0, quantity - reservedQty)`, then the location buffer is taken off
 * (`max(0, available - buffer)`, the buffer being the LocationStockBuffer row for that product and warehouse): THE ONE
 * PLACE the buffer reduces what a channel is told. It is looked up per stock row, so a buffer with no stock row has no effect
 * and never makes a product a candidate. Nothing else (allocation, on-hand, the WMS alignment pass) reads it. Extracted so
 * the exact same availability basis can be recomputed against a fresh re-read
 * immediately before pushing (the 1qsb stale-snapshot oversell guard).
 */
const nonNegative = (value: Decimal): Decimal => (value.lt(0) ? toDecimal(0) : value)

export function bufferKey(productId: string, warehouseId: string): string {
  return `${productId}\u0000${warehouseId}`
}

/** The location buffers for these warehouses (and, when scoped, these products). Read failure throws: never push unbuffered by accident. */
export async function loadLocationBuffers(whIds: string[], productIds: string[] | null): Promise<Map<string, number>> {
  const rows = await db.locationStockBuffer.findMany({
    where: { warehouseId: { in: whIds }, bufferQty: { gt: 0 }, ...(productIds ? { productId: { in: productIds } } : {}) },
    select: { productId: true, warehouseId: true, bufferQty: true },
  })
  return new Map(rows.map((r) => [bufferKey(r.productId, r.warehouseId), Number(r.bufferQty)]))
}

export function buildStockMaps(
  stockLevels: StockLevelSnapshotRow[],
  /**
   * Units WooCommerce already took off the store for orders IMS holds no reservation for (see
   * stock-held-orders.ts). Treated as extra reservations: taken out of each product's warehouse
   * rows in turn, never below 0.
   */
  heldUnits?: ReadonlyMap<string, number>,
  /** Units held back per location, keyed by bufferKey(productId, warehouseId). Absent or empty means no buffer anywhere. */
  buffers?: ReadonlyMap<string, number>,
): {
  stockByProduct: Map<string, number>
  stockByProductWarehouse: Map<string, Map<string, number>>
  /**
   * Products with at least one buffered location. Their figures are computed EXACTLY (Decimal, 2.3 - 0.3 is 2, not
   * 1.9999999999999998) so the single floor at the end cannot lose a unit; every other product keeps the arithmetic
   * it always had, so with no buffer anywhere the result is byte-identical to before.
   */
  exactProducts: ReadonlySet<string>
} {
  const stockByProduct = new Map<string, number>()
  const stockByProductWarehouse = new Map<string, Map<string, number>>()
  const heldRemaining = new Map<string, number>(heldUnits ?? [])
  const exactProducts = new Set<string>()
  if (buffers) {
    for (const sl of stockLevels) if ((buffers.get(bufferKey(sl.productId, sl.warehouseId)) ?? 0) > 0) exactProducts.add(sl.productId)
  }
  const exactHeldRemaining = new Map<string, Decimal>()
  const exactSum = new Map<string, Decimal>()
  for (const sl of stockLevels) {
    let available: number
    if (exactProducts.has(sl.productId)) {
      // The buffer comes off BEFORE the unreserved-order guard: WooCommerce only ever saw the buffered figure, so the
      // units it already took for orders IMS holds no reservation for came out of that, not out of the held-back units.
      let exact = nonNegative(toDecimal(sl.quantity).minus(toDecimal(sl.reservedQty)))
      const buffer = buffers?.get(bufferKey(sl.productId, sl.warehouseId)) ?? 0
      if (buffer > 0) exact = nonNegative(exact.minus(toDecimal(buffer)))
      const held = exactHeldRemaining.get(sl.productId) ?? toDecimal(heldRemaining.get(sl.productId) ?? 0)
      if (held.gt(0) && exact.gt(0)) {
        const taken = held.lt(exact) ? held : exact
        exact = exact.minus(taken)
        exactHeldRemaining.set(sl.productId, held.minus(taken))
      } else {
        exactHeldRemaining.set(sl.productId, held)
      }
      exactSum.set(sl.productId, (exactSum.get(sl.productId) ?? toDecimal(0)).plus(exact))
      available = exact.toNumber()
    } else {
      available = Math.max(0, Number(sl.quantity) - Number(sl.reservedQty))
      const held = heldRemaining.get(sl.productId) ?? 0
      if (held > 0 && available > 0) {
        const taken = Math.min(held, available)
        available -= taken
        heldRemaining.set(sl.productId, held - taken)
      }
      stockByProduct.set(sl.productId, (stockByProduct.get(sl.productId) ?? 0) + available)
    }
    const byWarehouse = stockByProductWarehouse.get(sl.productId) ?? new Map<string, number>()
    byWarehouse.set(sl.warehouseId, available)
    stockByProductWarehouse.set(sl.productId, byWarehouse)
  }
  for (const [productId, sum] of exactSum) stockByProduct.set(productId, sum.toNumber())
  return { stockByProduct, stockByProductWarehouse, exactProducts }
}

/**
 * Resolve the available quantity per candidate product: KITs are valued via the
 * recursive component-availability walk; everything else reads its summed
 * across-warehouse available stock. Pure over the supplied stock maps so it can
 * run on both the initial snapshot and a fresh re-read.
 */
export function computeAvailableByProduct(
  products: CandidateProduct[],
  warehouseIds: string[],
  stockByProduct: Map<string, number>,
  stockByProductWarehouse: Map<string, Map<string, number>>,
  productById: Map<string, CandidateProduct>,
  errors: string[],
  /** Components whose figures are exact because a location buffer applies (see buildStockMaps); their kit division is exact too. */
  exactProducts?: ReadonlySet<string>,
  nonInventoryHoldsKit = false,
): Map<string, number> {
  const availableByProduct = new Map<string, number>()
  const kitAvailabilityMemo = new Map<string, number>()
  const kitAvailabilityErrors = new Set<string>()
  for (const product of products) {
    const available = product.type === 'KIT'
      ? computeKitAvailability(
          product,
          warehouseIds,
          stockByProductWarehouse,
          productById,
          kitAvailabilityMemo,
          new Set<string>(),
          errors,
          kitAvailabilityErrors,
          exactProducts,
          nonInventoryHoldsKit,
        )
      : (stockByProduct.get(product.id) ?? 0)
    availableByProduct.set(product.id, available)
  }
  return availableByProduct
}

/**
 * 1qsb stale-snapshot oversell guard. Re-reads current stock (the same scope as the
 * run snapshot) and returns a fresh per-product available map, re-using buildStockMaps
 * + computeAvailableByProduct so the basis (floor, multi-warehouse summation, recursive
 * kit-BOM) matches the snapshot. The caller drives each push qty from
 * min(snapshot, fresh) BEFORE the unchanged-product dedupe, so a product whose stock
 * dropped after the snapshot is re-valued in time to still be pushed (not skipped as
 * "unchanged" and left stale-high at WooCommerce).
 */
/**
 * Resolve the integer `stock_quantity` to push to WooCommerce for one product.
 *
 * - `forcedZero` (lifecycle EOL/archived etc.) → 0.
 * - Otherwise: `min(snapshotAvailable, freshAvailable)` then floored.
 *
 * The `min` is the 1qsb oversell guard (CLAMP DOWN ONLY): the per-run qty can fall
 * to the freshly re-read value but never rise above what the run snapshot saw, so a
 * stale-high quantity is never pushed.
 *
 * The floor is 1qsb Part-1 (by design, do NOT "fix"): the inputs are summed across
 * all syncToStore warehouses (see buildStockMaps) and WooCommerce `stock_quantity` is
 * integer-only — it cannot represent 2.6. IMS keeps the true fractional figure
 * internally; flooring DOWN is the oversell-safe direction (WC under-reports, never
 * over-reports). Pushing a ceil/fractional value would risk overselling the partial unit.
 */
export function resolvePushStockQuantity(
  snapshotAvailable: number,
  freshAvailable: number,
  forcedZero: boolean,
): number {
  if (forcedZero) return 0
  return Math.floor(Math.min(snapshotAvailable, freshAvailable))
}

/** The store's explicit "no such order" answer: 404 carrying the order-id code. A 404 from a missing route (wrong base URL) does not count. */
export function isWcOrderNotFoundError(error: string): boolean {
  return /^WC API error: 404\b/.test(error) && error.includes('woocommerce_rest_shop_order_invalid_id')
}

/** The real I/O behind the unreserved-order guard. Read-only: one paged GET per call, two DB reads. */
function buildWcHeldUnitsDeps(creds: ConnectorCredentials, database: typeof db = db): WcHeldUnitsDeps {
  return {
    fetchOrdersPage: async (params) => {
      try {
        const { data, error, totalItems, totalItemsPresent } = await wcFetch('/orders', params, creds)
        return { data, error, totalItems: totalItemsPresent ? totalItems : null }
      } catch (e) {
        return { data: null, error: `WC fetch threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` }
      }
    },
    fetchOrderById: async (wcOrderId) => {
      try {
        const { data, error } = await wcFetch(`/orders/${encodeURIComponent(wcOrderId)}`, {}, creds)
        if (error) return { error, notFound: isWcOrderNotFoundError(error) }
        return { data }
      } catch (e) {
        return { error: `WC fetch threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` }
      }
    },
    findImportedOrders: async (externalOrderIds) => {
      const out = new Map<string, Map<string, number>>()
      if (externalOrderIds.length === 0) return out
      const links = await database.shoppingOrderLink.findMany({
        where: { connector: 'woocommerce', externalOrderId: { in: externalOrderIds } },
        select: { externalOrderId: true, orderId: true },
      })
      if (links.length === 0) return out
      const orderIds = links.map((l) => l.orderId)
      // What IMS holds against each order, per product: the allocation rows (kept after dispatch, so they already cover shipped
      // units) or the shipped quantity if the rows are gone, whichever is larger.
      const allocations = await database.orderAllocation.findMany({ where: { orderId: { in: orderIds } }, select: { orderId: true, productId: true, qty: true } })
      const shipped = await database.shipmentLine.findMany({ where: { shipment: { orderId: { in: orderIds } } }, select: { productId: true, qty: true, shipment: { select: { orderId: true } } } })
      const sum = (rows: { orderId: string; productId: string; qty: unknown }[]) => {
        const m = new Map<string, Map<string, number>>()
        for (const r of rows) {
          const per = m.get(r.orderId) ?? new Map<string, number>()
          per.set(r.productId, (per.get(r.productId) ?? 0) + Number(r.qty))
          m.set(r.orderId, per)
        }
        return m
      }
      const allocated = sum(allocations)
      const shippedBy = sum(shipped.map((r) => ({ orderId: r.shipment.orderId, productId: r.productId, qty: r.qty })))
      for (const l of links) {
        const per = new Map<string, number>()
        for (const source of [allocated.get(l.orderId), shippedBy.get(l.orderId)]) {
          for (const [productId, qty] of source ?? []) per.set(productId, Math.max(per.get(productId) ?? 0, qty))
        }
        out.set(l.externalOrderId, per)
      }
      return out
    },
    findVariationIdsByParentExternalId: async (parentExternalIds) => {
      if (parentExternalIds.length === 0) return []
      const rows = await database.product.findMany({
        where: { parent: { externalProductId: { in: parentExternalIds.map((n) => BigInt(n)) } } },
        select: { id: true },
      })
      return rows.map((r) => r.id)
    },
    findProducts: async (externalIds, skus) => {
      const select = {
        id: true, sku: true, type: true, externalProductId: true,
        productComponents: { select: { componentId: true, qty: true } },
      } as const
      const found = new Map<string, HeldProductRef>()
      const add = (rows: { id: string; sku: string; type: string; externalProductId: bigint | number | null; productComponents: { componentId: string; qty: unknown }[] }[]) => {
        for (const r of rows) {
          found.set(r.id, {
            id: r.id, sku: r.sku, type: r.type,
            externalProductId: r.externalProductId == null ? null : Number(r.externalProductId),
            components: r.productComponents.map((c) => ({ componentId: c.componentId, qty: Number(c.qty) })),
          })
        }
      }
      const or: Prisma.ProductWhereInput[] = []
      if (externalIds.length) or.push({ externalProductId: { in: externalIds.map((n) => BigInt(n)) } })
      if (skus.length) or.push({ sku: { in: skus } })
      if (or.length === 0) return []
      add(await database.product.findMany({ where: { OR: or }, select }))
      // Reach every kit component, nested kits included (bounded: a cycle adds nothing new).
      for (let depth = 0; depth < 8; depth++) {
        const need = [...new Set([...found.values()].flatMap((p) => p.components.map((c) => c.componentId)))].filter((id) => !found.has(id))
        if (need.length === 0) break
        add(await database.product.findMany({ where: { id: { in: need } }, select }))
      }
      return [...found.values()]
    },
  }
}

async function computeFreshAvailableByProduct(
  products: CandidateProduct[],
  productById: Map<string, CandidateProduct>,
  whIds: string[],
  scopedStockProductIds: string[] | null,
  heldUnits?: ReadonlyMap<string, number>,
): Promise<Map<string, number>> {
  const freshStockLevels = await db.stockLevel.findMany({
    where: {
      warehouseId: { in: whIds },
      ...(scopedStockProductIds ? { productId: { in: scopedStockProductIds } } : {}),
    },
    select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
  })
  const { stockByProduct, stockByProductWarehouse, exactProducts } = buildStockMaps(freshStockLevels, heldUnits, await loadLocationBuffers(whIds, scopedStockProductIds))
  // Throwaway error sink: any kit-cycle diagnostics were already surfaced from the
  // snapshot pass; recomputing here must not double-report them.
  return computeAvailableByProduct(
    products,
    whIds,
    stockByProduct,
    stockByProductWarehouse,
    productById,
    [],
    exactProducts,
    await nonInventoryPartsHoldKits(),
  )
}

/**
 * o3d-hqvrp.105: true when a warehouse connector is enabled. Kits with a NON_INVENTORY part then stay at 0:
 * the warehouse bundle is built from linked products only and the warehouse reads no order comments, so a kit
 * sold here could not be fulfilled there. With no connector enabled the part is simply ignored.
 */
async function nonInventoryPartsHoldKits(): Promise<boolean> {
  return enabledWmsConnectorIds(await getIntegrationPluginState()).length > 0
}

function computeKitAvailability(
  product: CandidateProduct,
  warehouseIds: string[],
  stockByProductWarehouse: Map<string, Map<string, number>>,
  productById: Map<string, CandidateProduct>,
  memo: Map<string, number>,
  stack: Set<string>,
  errors: string[],
  seenCycleErrors: Set<string>,
  exactProducts?: ReadonlySet<string>,
  nonInventoryHoldsKit = false,
): number {
  // yi4m: the result depends on the warehouse set passed in — a nested KIT is evaluated
  // per single warehouse (computeKitAvailability(nested, [warehouseId], …)) while a
  // top-level KIT gets the full list. Key the memo by (product, warehouse set) so warehouse
  // A's nested result is not reused for warehouse B (which would over/under-state the
  // KIT-of-KIT). Cycle detection (`stack`) stays keyed by product id — it's path-based.
  const memoKey = `${product.id}|${warehouseIds.join(',')}`
  if (memo.has(memoKey)) return memo.get(memoKey) ?? 0
  if (product.productComponents.length === 0) {
    memo.set(memoKey, 0)
    return 0
  }
  if (nonInventoryHoldsKit && product.productComponents.some((c) => isKitIgnoredComponentType(c.component.type))) {
    // A warehouse connector is enabled and cannot yet be told about a non-stock part (a NON_INVENTORY part
    // has no warehouse product link, so the bundle never syncs, and the warehouse does not read order comments).
    // Selling the kit in WooCommerce would send the warehouse an order it cannot fulfil, so it stays at 0.
    memo.set(memoKey, 0)
    return 0
  }
  if (stack.has(product.id)) {
    const cycleKey = [...stack, product.id].join(' -> ')
    if (!seenCycleErrors.has(cycleKey)) {
      errors.push(`KIT cycle detected: ${cycleKey}`)
      seenCycleErrors.add(cycleKey)
    }
    memo.set(memoKey, 0)
    return 0
  }

  stack.add(product.id)

  let total = 0
  for (const warehouseId of warehouseIds) {
    let kitsInWarehouse = Infinity
    // o3d-hqvrp.105: a NON_INVENTORY component (service, leaflet, gift wrap) has no stock rows by design and
    // imposes no limit; counting it as floor(0/qty) pinned every such kit at 0. A VARIABLE component is NOT
    // skipped (it fails closed at 0 below: skipping made a kit look sellable while every variation was out).
    let limitedByStockTracked = false
    for (const component of product.productComponents) {
      if (isKitIgnoredComponentType(component.component.type)) continue
      limitedByStockTracked = true
      const required = Number(component.qty)
      if (required <= 0) {
        kitsInWarehouse = 0
        break
      }
      if (component.component.lifecycleStatus === 'ARCHIVED') {
        kitsInWarehouse = 0
        break
      }
      let available = Math.max(0, stockByProductWarehouse.get(component.componentId)?.get(warehouseId) ?? 0)
      if (component.component.type === 'KIT') {
        const nested = productById.get(component.componentId)
        available = nested
          ? computeKitAvailability(nested, [warehouseId], stockByProductWarehouse, productById, memo, stack, errors, seenCycleErrors, exactProducts, nonInventoryHoldsKit)
          : 0
      }
      // A buffered component divides exactly (0.9 / 0.3 is 3), so the floor cannot lose a kit to binary rounding.
      const kitsFromComponent = exactProducts?.has(component.componentId) && component.component.type !== 'KIT'
        ? toDecimal(available).div(toDecimal(required)).floor().toNumber()
        : Math.floor(available / required)
      kitsInWarehouse = Math.min(kitsInWarehouse, kitsFromComponent)
    }
    // All components ignored (an all-NON_INVENTORY kit): nothing limits it, nothing consumes stock. Fail closed.
    total += kitsInWarehouse === Infinity || !limitedByStockTracked ? 0 : kitsInWarehouse
  }

  stack.delete(product.id)
  memo.set(memoKey, total)
  return total
}

async function preflightEffectiveTargets(
  products: CandidateProduct[],
  effectiveTargets: Map<string, EffectiveTarget>,
  creds: ConnectorCredentials,
): Promise<{
  verifiedByProductId: Map<string, string>
  checkedProductIds: Set<string>
  outageDetected: boolean
  preflightErrors: string[]
}> {
  const productById = new Map(products.map((product) => [product.id, product]))
  const verifiedByProductId = new Map<string, string>()
  const checkedProductIds = new Set<string>()
  const preflightErrors: string[] = []

  let totalAttempts = 0
  let failedAttempts = 0

  const standardEntries: { productId: string; externalId: number }[] = []
  const variantEntries: { productId: string; externalId: number; parentWcId: number }[] = []
  for (const [productId, target] of effectiveTargets) {
    const product = productById.get(productId)
    if (!product) continue
    if (isVariationCandidate(product) && target.parentWcId != null) {
      variantEntries.push({ productId, externalId: target.externalId, parentWcId: target.parentWcId })
    } else {
      standardEntries.push({ productId, externalId: target.externalId })
    }
  }

  if (standardEntries.length > 0) {
    const standard = await preflightCachedIds(
      [...new Set(standardEntries.map((entry) => entry.externalId))],
      creds,
    )
    totalAttempts += standard.attempts
    failedAttempts += standard.failedAttempts
    preflightErrors.push(...standard.preflightErrors)

    const productIdsByWcId = new Map<number, string[]>()
    for (const entry of standardEntries) {
      const list = productIdsByWcId.get(entry.externalId) ?? []
      list.push(entry.productId)
      productIdsByWcId.set(entry.externalId, list)
    }

    for (const [externalId, productIds] of productIdsByWcId) {
      if (standard.checkedIds.has(externalId)) {
        for (const productId of productIds) checkedProductIds.add(productId)
      }
      const sku = standard.verified.get(externalId)
      if (sku !== undefined) {
        for (const productId of productIds) verifiedByProductId.set(productId, sku)
      }
    }
  }

  const variantEntriesByParent = new Map<number, typeof variantEntries>()
  for (const entry of variantEntries) {
    const list = variantEntriesByParent.get(entry.parentWcId) ?? []
    list.push(entry)
    variantEntriesByParent.set(entry.parentWcId, list)
  }

  for (const [parentWcId, entries] of variantEntriesByParent) {
    for (let i = 0; i < entries.length; i += PREFLIGHT_PAGE_SIZE) {
      totalAttempts++
      const batch = entries.slice(i, i + PREFLIGHT_PAGE_SIZE)
      const ids = batch.map((entry) => entry.externalId)
      const { data, error } = await safeWcFetch(
        `/products/${parentWcId}/variations`,
        { include: ids.join(','), per_page: String(PREFLIGHT_PAGE_SIZE) },
        creds,
      )
      if (error) {
        const sampleSku = productById.get(batch[0]?.productId ?? '')?.sku ?? String(parentWcId)
        // A 404 means the PARENT product is gone in WC (deleted), so the cached
        // parent id is permanently stale. Mark the variants CHECKED (but leave
        // them unverified) so the caller clears their cached ids — next run they
        // re-resolve via the parent SKU (which re-fetches a fresh parent id).
        // Otherwise the stale parent id keeps them perpetually skipped+re-seeded.
        // Don't count it as a failed attempt: a 404 is a definitive answer, not a
        // transport failure, so it must not contribute to outage detection.
        if (isWcNotFoundError(error)) {
          for (const entry of batch) checkedProductIds.add(entry.productId)
          preflightErrors.push(`variant group ${sampleSku}: parent ${parentWcId} not found (404) — clearing cached ids to re-resolve via parent SKU`)
          continue
        }
        failedAttempts++
        preflightErrors.push(`variant group ${sampleSku}: ${error}`)
        continue
      }

      const variations = Array.isArray(data) ? (data as WcVariation[]) : []
      const verifiedByWcId = new Map<number, string>()
      for (const variation of variations) {
        if (typeof variation.id === 'number' && typeof variation.sku === 'string') {
          verifiedByWcId.set(variation.id, variation.sku)
        }
      }

      for (const entry of batch) {
        checkedProductIds.add(entry.productId)
        const sku = verifiedByWcId.get(entry.externalId)
        if (sku !== undefined) {
          verifiedByProductId.set(entry.productId, sku)
        }
      }
    }
  }

  return {
    verifiedByProductId,
    checkedProductIds,
    outageDetected: totalAttempts > 0 && failedAttempts === totalAttempts,
    preflightErrors,
  }
}

async function pushVariantBatchWithFence(
  entries: VariantPushEntry[],
  creds: ConnectorCredentials,
  expectedVersion: string,
): Promise<
  | { status: 'version_changed'; currentVersion: string }
  | { status: 'push_error'; error: string }
  | { status: 'ok'; outcome: BatchReconcileOutcome }
> {
  const parentWcId = entries[0]?.parentWcId
  if (parentWcId == null) {
    return { status: 'push_error', error: 'variant batch missing parent Woo id' }
  }

  const precheck = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const versionRow = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const currentVersion = versionRow?.value ?? '0'
    if (currentVersion !== expectedVersion) {
      return { status: 'version_changed' as const, currentVersion }
    }
    return { status: 'ok' as const }
  }, {
    timeout: WC_PUSH_BATCH_TX_TIMEOUT_MS,
  })
  if (precheck.status === 'version_changed') {
    return precheck
  }

  const { data, error } = await safeWcPost(
    `/products/${parentWcId}/variations/batch`,
    { update: entries.map((entry) => entry.payload) },
    creds,
  )
  if (error) {
    return { status: 'push_error' as const, error }
  }

  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const versionRow = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const currentVersion = versionRow?.value ?? '0'
    if (currentVersion !== expectedVersion) {
      return { status: 'version_changed' as const, currentVersion }
    }
    const outcome = await reconcileBatchResponse(tx, entries, data)

    for (const entry of outcome.successEntries) {
      await tx.shoppingSyncLog.create({
        data: {
          direction: 'TO_CONNECTOR',
          status: 'SYNCED',
          entityType: 'StockLevel',
          externalId: String(entry.externalId),
          payload: JSON.parse(JSON.stringify({ stock_quantity: entry.payload.stock_quantity })),
          syncedAt: new Date(),
        },
      })
    }

    await persistSuccessfulPushState(tx, outcome.successEntries)

    return {
      status: 'ok' as const,
      outcome,
    }
  }, {
    timeout: WC_PUSH_BATCH_TX_TIMEOUT_MS,
  })
}

/** The most variation pages read for one parent (WooCommerce caps a page at 100; the product import reads up to 1,000 variations). */
const MAX_VARIATION_PAGES = 20

/**
 * Every variation of a parent, paged. Reading page 1 alone left variants beyond the first 100 counted as unmatched and never
 * pushed. A failed later page is an error (a partial list must not pass as complete); a short page ends the read.
 */
async function fetchAllVariationsOfParent(
  parentWcId: number,
  creds: ConnectorCredentials,
): Promise<{ data: unknown; error?: string; overCap?: boolean }> {
  const all: unknown[] = []
  for (let page = 1; page <= MAX_VARIATION_PAGES; page++) {
    const res = await safeWcFetch(
      `/products/${parentWcId}/variations`,
      { per_page: '100', page: String(page) },
      creds,
    )
    if (res.error) return { data: null, error: res.error }
    const rows = Array.isArray(res.data) ? res.data : []
    all.push(...rows)
    if (rows.length < 100) return { data: all }
  }
  return { data: null, overCap: true, error: `parent WC ${parentWcId} has more than ${MAX_VARIATION_PAGES * 100} variations; refusing a partial read` }
}

/**
 * Resolve SKUs → WC product ids with bounded parallelism.
 * Returns both resolved ids and any transport errors so the caller can
 * distinguish a WC outage from a true catalog mismatch.
 *
 * Fails closed on SKU ambiguity: if WooCommerce returns more than one
 * product for the same SKU, we refuse to cache or push anything for it.
 * `per_page=2` is deliberately the smallest page size that lets us
 * detect duplicates. Without this check, preflight cannot save us: the
 * cached id still carries the right SKU, so drift detection would never
 * fire, and stock updates would silently target the wrong product.
 *
 * Ambiguity is reported via `errors` (so the caller skips it exactly
 * like a transport failure) but is NOT counted toward `failedAttempts`,
 * so a catalog full of duplicate SKUs doesn't trigger false "WC outage"
 * bail-out.
 */
async function resolveSkusInParallel(
  products: CandidateProduct[],
  creds: ConnectorCredentials,
): Promise<{
  resolved: Map<string, EffectiveTarget>
  errors: { sku: string; error: string }[]
  totalAttempts: number
  failedAttempts: number
  /** Parents left out of this pass (over the variation cap only; page and transport errors stay in `errors`). Their variants are neither errors nor unmatched. */
  skippedParents: { parentSku: string; skus: string[]; reason: string }[]
}> {
  const skippedParents: { parentSku: string; skus: string[]; reason: string }[] = []
  const resolved = new Map<string, EffectiveTarget>()
  const errors: { sku: string; error: string }[] = []
  let totalAttempts = 0
  let failedAttempts = 0

  const variants = products.filter((product) => isVariationCandidate(product))
  const standardProducts = products.filter((product) => !isVariationCandidate(product))

  const variantGroups = new Map<string, CandidateProduct[]>()
  for (const product of variants) {
    const parentSku = product.parent?.sku
    if (!parentSku) {
      errors.push({ sku: product.sku, error: 'variant has no parent SKU in IMS; cannot resolve Woo variation id' })
      continue
    }
    const list = variantGroups.get(parentSku) ?? []
    list.push(product)
    variantGroups.set(parentSku, list)
  }

  for (const [parentSku, group] of variantGroups) {
    totalAttempts++
    const parentLookup = await safeWcFetch('/products', { sku: parentSku, per_page: '2' }, creds)
    if (parentLookup.error) {
      failedAttempts++
      for (const product of group) {
        errors.push({ sku: product.sku, error: `parent SKU ${parentSku}: ${parentLookup.error}` })
      }
      continue
    }
    const parents = (parentLookup.data as WcFullProduct[] | null) ?? []
    if (parents.length === 0) continue
    if (parents.length > 1) {
      for (const product of group) {
        errors.push({
          sku: product.sku,
          error: `ambiguous parent SKU ${parentSku} — WooCommerce returned ${parents.length}+ products`,
        })
      }
      continue
    }

    const parentWcId = parents[0]?.id
    if (typeof parentWcId !== 'number') continue

    // o3d-hqvrp.104: the parent's whole variation list is read at most ONCE per parent (not once per 100-variant batch), and a parent whose
    // list cannot be read is skipped for this pass instead of failing its variants (which would hold the daily reconcile window for good).
    let allVariations: Awaited<ReturnType<typeof fetchAllVariationsOfParent>> | undefined
    let skipped: { parentSku: string; skus: string[]; reason: string } | undefined

    for (let i = 0; i < group.length; i += WC_VARIATION_BATCH_SIZE) {
      const batch = group.slice(i, i + WC_VARIATION_BATCH_SIZE)
      totalAttempts++
      const lookup = await safeWcFetch(
        `/products/${parentWcId}/variations`,
        { per_page: String(WC_VARIATION_BATCH_SIZE), include: batch.map((product) => product.externalProductId != null ? Number(product.externalProductId) : 0).filter((id) => id > 0).join(',') },
        creds,
      )

      if (!lookup.error && Array.isArray(lookup.data) && batch.every((product) => product.externalProductId != null)) {
        const bySku = new Map<string, WcVariation[]>()
        for (const variation of lookup.data as WcVariation[]) {
          const list = bySku.get(variation.sku) ?? []
          list.push(variation)
          bySku.set(variation.sku, list)
        }
        for (const product of batch) {
          const matches = bySku.get(product.sku) ?? []
          if (matches.length === 1 && typeof matches[0]?.id === 'number') {
            resolved.set(product.sku, { externalId: matches[0].id, parentWcId })
            continue
          }
          if (matches.length > 1) {
            errors.push({
              sku: product.sku,
              error: `ambiguous — WooCommerce returned ${matches.length}+ variations sharing this SKU under parent ${parentSku}`,
            })
          }
        }
        continue
      }

      allVariations ??= await fetchAllVariationsOfParent(parentWcId, creds)
      const variationLookup = allVariations
      if (variationLookup.error) {
        if (!variationLookup.overCap) {
          // A page or transport error is transient: report it per SKU exactly as before, so a SALE outbox job stays queued
          // (shouldRetainJob keys on errors) and the reconcile window is held. Only the deterministic over-cap case is skipped.
          failedAttempts++
          for (const product of batch) errors.push({ sku: product.sku, error: variationLookup.error })
          continue
        }
        if (!skipped) {
          skipped = { parentSku, skus: [], reason: variationLookup.error }
          skippedParents.push(skipped)
        }
        skipped.skus.push(...batch.map((product) => product.sku))
        continue
      }
      const variations = (variationLookup.data as WcVariation[] | null) ?? []
      const bySku = new Map<string, WcVariation[]>()
      for (const variation of variations) {
        const list = bySku.get(variation.sku) ?? []
        list.push(variation)
        bySku.set(variation.sku, list)
      }
      for (const product of batch) {
        const matches = bySku.get(product.sku) ?? []
        if (matches.length === 0) continue
        if (matches.length > 1) {
          errors.push({
            sku: product.sku,
            error: `ambiguous — WooCommerce returned ${matches.length}+ variations sharing this SKU under parent ${parentSku}`,
          })
          continue
        }
        const variationId = matches[0]?.id
        if (typeof variationId === 'number') {
          resolved.set(product.sku, { externalId: variationId, parentWcId })
        }
      }
    }
  }

  let cursor = 0
  async function worker() {
    while (cursor < standardProducts.length) {
      const idx = cursor++
      const product = standardProducts[idx]
      const sku = product.sku
      totalAttempts++
      const { data, error } = await safeWcFetch('/products', { sku, per_page: '2' }, creds)
      if (error) {
        failedAttempts++
        errors.push({ sku, error })
        continue
      }
      const wcProducts = (data as WcFullProduct[] | null) ?? []
      if (wcProducts.length === 0) continue
      if (wcProducts.length > 1) {
        errors.push({
          sku,
          error: `ambiguous — WooCommerce returned ${wcProducts.length}+ products sharing this SKU; refusing to bind mapping until catalog is deduplicated`,
        })
        continue
      }
      const externalId = wcProducts[0]?.id
      if (typeof externalId === 'number') {
        resolved.set(sku, { externalId })
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(SKU_LOOKUP_CONCURRENCY, standardProducts.length) },
    () => worker(),
  )
  await Promise.all(workers)
  return { resolved, errors, totalAttempts, failedAttempts, skippedParents }
}

// ---------------------------------------------------------------------------
// Manual stock-push progress (mirrors the manual product-sync progress so the
// UI can show a live "X of Y synced" count while the background push runs).
// ---------------------------------------------------------------------------

const MANUAL_STOCK_SYNC_JOB_KEY = 'manual_wc_stock_sync_job'
const MANUAL_STOCK_SYNC_STALE_MS = 30 * 60 * 1000

export type ManualStockSyncProgress = {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
  processed: number
  synced: number
  total: number
  errors: string[]
  startedAt?: string
  updatedAt?: string
}

const INITIAL_MANUAL_STOCK_SYNC_PROGRESS: ManualStockSyncProgress = {
  status: 'idle', message: '', processed: 0, synced: 0, total: 0, errors: [],
}

async function saveManualStockSyncProgress(progress: ManualStockSyncProgress): Promise<void> {
  await db.setting.upsert({
    where: { key: MANUAL_STOCK_SYNC_JOB_KEY },
    create: { key: MANUAL_STOCK_SYNC_JOB_KEY, value: JSON.stringify(progress) },
    update: { value: JSON.stringify(progress) },
  })
}

export async function getManualWcStockSyncProgress(): Promise<ManualStockSyncProgress> {
  const row = await db.setting.findUnique({ where: { key: MANUAL_STOCK_SYNC_JOB_KEY } })
  if (!row?.value) return INITIAL_MANUAL_STOCK_SYNC_PROGRESS
  try {
    return JSON.parse(row.value) as ManualStockSyncProgress
  } catch {
    return INITIAL_MANUAL_STOCK_SYNC_PROGRESS
  }
}

/**
 * Start the manual full stock push in the background and persist a progress
 * record the UI polls. Deduped: a second start while one is already running
 * (and fresh) is a no-op.
 */
export async function startManualWcStockSync(): Promise<void> {
  const current = await getManualWcStockSyncProgress()
  if (current.status === 'running') {
    const updatedAt = current.updatedAt ? Date.parse(current.updatedAt) : NaN
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt < MANUAL_STOCK_SYNC_STALE_MS) return
  }

  const progress: ManualStockSyncProgress = {
    ...INITIAL_MANUAL_STOCK_SYNC_PROGRESS,
    status: 'running',
    message: 'Preparing WooCommerce stock push…',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await saveManualStockSyncProgress(progress)

  // Run the push detached rather than via after(): on the self-hosted node
  // server the unawaited promise runs to completion in the background, whereas
  // after() callbacks proved unreliable in dev mode (Turbopack) — the callback
  // never fired and the progress record stayed frozen at "Preparing".
  void runManualWcStockPush(progress).catch(async (error) => {
    progress.status = 'error'
    progress.message = error instanceof Error ? error.message : String(error)
    progress.errors = [...progress.errors, progress.message]
    progress.updatedAt = new Date().toISOString()
    await saveManualStockSyncProgress(progress)
  })
}

/** The errors the manual sync screen shows (first 20): a mid-run rebind abort is listed FIRST so per-item errors cannot push it out. */
export function manualProgressErrors(result: { errors: string[]; abortedRemaining?: number; abortNotice?: string }): string[] {
  if (!result.abortedRemaining || !result.abortNotice) return result.errors.slice(0, 20)
  const notice = result.abortNotice
  return [notice, ...result.errors.filter((e) => !notice.includes(e)).slice(0, 19)]
}

async function runManualWcStockPush(progress: ManualStockSyncProgress): Promise<void> {
  const result = await pushStockToWc({
    forceAll: true,
    source: 'MANUAL',
    onProgress: async (snap) => {
      progress.status = 'running'
      progress.processed = snap.processed
      progress.synced = snap.synced
      progress.total = snap.total
      progress.message =
        snap.phase === 'resolving'
          ? `Resolving ${snap.total} new product(s) against WooCommerce…`
          : snap.phase === 'verifying'
            ? `Verifying ${snap.total} product mapping(s) against WooCommerce…`
            : snap.total > 0
              ? `Pushing stock to WooCommerce — ${snap.synced} of ${snap.total} synced`
              : 'No changed products to push'
      progress.updatedAt = new Date().toISOString()
      await saveManualStockSyncProgress(progress)
    },
  })

  // A gate abort (sync disabled, no credentials, no syncToStore warehouses)
  // carries no errors[] but must not read as success: the operator explicitly
  // asked for a push and nothing was pushed.
  progress.status = result.errors.length > 0 || result.aborted === true ? 'error' : 'done'
  progress.synced = result.synced
  progress.total = Math.max(progress.total, result.synced)
  progress.errors = manualProgressErrors(result)
  progress.message = result.aborted === true
    ? `${result.message?.trim() || 'Stock push refused'} — nothing was pushed`
    : result.abortedRemaining
      ? `Stock push aborted part-way: WooCommerce credentials were rebound mid-run, ${result.abortedRemaining} push(es) were never attempted — ${result.synced} synced`
    : result.message?.trim()
      ? result.message.trim()
      : result.errors.length > 0
        ? `Stock push finished with ${result.errors.length} error(s) — ${result.synced} synced`
        : result.synced > 0
          ? `Stock push complete — ${result.synced} product(s) synced to WooCommerce`
          : 'Stock push complete — all products already in sync'
  progress.updatedAt = new Date().toISOString()
  await saveManualStockSyncProgress(progress)
}
