/**
 * Bidirectional product sync between WooCommerce and IMS.
 */

import { cleanShopDescription } from '@/lib/products/shop-description'
import { giftCardMarkForNewVariation } from '@/lib/domain/sales/gift-card-product'
import { cleanShopName, encodeShopName, sameShopName } from '@/lib/products/shop-name'
import { readWcHsCodeMirror } from './hs-code-mirror'
import { readWcLabelFields } from './label-attributes'
import { advancePullCursor, describeWcPageWalkCeilingPartialAdvance, wcPartialAdvanceCursor, wcPullCursorCandidate } from './read-cursor'
import { walkWcModifiedKeyset } from './modified-keyset-walk'
import { parseWcGmtInstant } from './receipt-settlement-rate'
import { readWcProductPushDecision } from './product-push-gate'
import { readProductIdentifierSplitEnabled } from '@/lib/domain/products/identifier-split-flag'
import { planWcIdentifierWrite, wcIdentifierSnapshot, wcResponseConfirmsMpn } from './product-identifiers'
import { after } from 'next/server'
import { db } from '@/lib/db'
import { leaveLinkedUncleared, lockTargetCategories, movePrimaryCategories, readPrimaryCategories } from '@/lib/products/primary-category-link'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { getSettingValue } from '@/lib/settings-store'
import { isWcProductPullExcluded, loadWcProductPullExclusions, normaliseExcludedSku, wcProductPullExclusionsStillHold, type WcProductPullExclusions } from './product-pull-exclusions'
import {
  MAX_PERMANENT_CONFLICT_REATTEMPTS,
  MAX_STORED_PERMANENT_CONFLICTS,
  readPermanentConflicts,
  recordPermanentConflictDelta,
  recordPermanentConflictDeltaIn,
  selectPermanentConflictReattempts,
  PERMANENT_CONFLICT_ATTEMPT_WARNING_THRESHOLD,
  type PermanentConflictDelta,
} from './product-permanent-conflicts'
import { wcFetch, wcPut, WC_PAGINATION_UNKNOWN, MAX_WC_PAGE_WALK_PAGES, describeWcPageWalkCeilingStall } from '../api'
import { ensureWcCategoryTreeMirrored, resolveImsCategoryId } from './category-mirror'
import { getWcSourceLanguage, readWcLanguage } from './shop-language'
import { isPermanentProductSyncConflict, WcVariationLimitExceededError } from './product-sync-errors'
import {
  WC_PRODUCT_WRITE_LOCK_NAMESPACE,
  WC_SETTINGS_VERSION_KEY,
  WC_SYNC_ADVISORY_LOCK_KEY,
  resolveWcProductWriteLockIds,
  wcProductWriteLockKeys,
} from '../sync-lock'
import {
  assertWcRowNotClaimedByAnotherWcObject,
  WcProductTransformBlockedError,
  WcProductWriteRaceError,
  WcSettingsVersionChangedError,
} from './product-sync-errors'
import { WC_CREDENTIAL_SETTING_KEYS, resolveWcCredentialsFromRows } from '../credentials'
import type { ConnectorCredentials } from '../../types'
import { DEFAULT_COUNTRY_OF_ORIGIN } from '@/lib/countries'
import { invalidateStaleHsProposal } from '@/lib/trade/hs-classification-trigger'
import { extractWcCustomsFields, type WcCustomsFields, type WcRejectedCustomsValue } from './customs-fields'
import {
  deriveLifecycleStatusFromWooStatus,
} from '@/lib/products/lifecycle'
import {
  changesSince,
  lifecycleFields,
  lockOwnStatuses,
  lockProductStatus,
  ownStatusOf,
  rederiveChildren,
  snapshotChildren,
  type StatusChange,
} from '@/lib/products/status-inheritance'
import { runStatusChangeSideEffects } from '@/lib/products/status-change-effects'
import { kickShopStatusSync, ownStatusFromShop, queueShopStatusSync, SWITCH_OFF_WRITES_PER_DAY } from '@/lib/products/shop-status'
import { queueWmsDiscontinueSync } from '@/lib/domain/wms/product-discontinue'
import {
  connectorVariationAdoptionChangesStructure,
  decideConnectorParentWrite,
  describeParentShapeNotApplied,
  isConnectorTypeWriteSuppressed,
  refuseVariationAdoption,
  summarizeWcProductStructureConflicts,
  type ConnectorParentWriteDecision,
  type VariationAdoptionRefusal,
  type WcProductStructureConflict,
} from './product-structure-policy'
import {
  findProductsWithTransformBlockers,
  getProductTransformBlockers,
  hasProductTransformBlockers,
  summarizeTransformBlockers,
  PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE,
} from '@/lib/products/type-transforms'
import { bumpFulfillmentGraphVersions } from '@/lib/products/component-graph-edit-guard'
import { Prisma } from '@/app/generated/prisma/client'
import { WC_PRODUCT_PUSH_RECORD_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { barcodeTwinMessage, findBarcodeTwin, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { runWithWcAttemptFence } from '../attempt-fence'
import type { ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import type { WcFullProduct, WcVariation, SyncResult } from './types'
import { releaseRemovedWcImage, storeWcProductContent, storeWcVariationContentBatch } from './product-content'

const WEBHOOK_PRIMARY_FRESH_MS = 24 * 60 * 60 * 1000
const MANUAL_PRODUCT_SYNC_JOB_KEY = 'manual_wc_product_sync_job'
const MANUAL_PRODUCT_SYNC_STALE_MS = 30 * 60 * 1000

/**
 * Budget for the single product-write transaction (o3d-uh2). Every remote fetch
 * happens BEFORE the transaction opens, so this covers local writes only: one
 * parent row, N variant rows and the option/sync-log rows. Prisma's 5s default is
 * too tight for a product with several hundred variations, but the ceiling stays
 * low enough that a wedged transaction cannot hold its row locks indefinitely.
 */
export const PRODUCT_WRITE_TX_TIMEOUT_MS = 60_000
export const PRODUCT_WRITE_TX_MAX_WAIT_MS = 15_000

/**
 * A connector may never silently destroy IMS-owned structure (o3d-y89x, o3d-8s89, o3d-h2cz).
 *
 * The per-type reasoning lives in ./product-structure-policy.ts, next to the allow-list it
 * justifies. What this file adds is the two places the policy is applied — the parent update
 * and applyVariations — and the answer to the question the policy cannot answer on its own:
 * what happens to the WooCommerce data the policy refuses to apply.
 *
 * Two outcomes, and the line between them is whether anything went UNAPPLIED:
 *
 *   - A suppressed `type` write with nothing left over is a WARNING and the sync SUCCEEDS.
 *     An IMS KIT whose WooCommerce twin is `simple` is the ordinary, correct pairing for a
 *     bundle; refusing it would stop that product receiving price and status updates
 *     forever, which is strictly worse than the type being out of step.
 *   - A WooCommerce object that now exists in WooCommerce and NOWHERE in IMS is a
 *     CONFLICT: the sync records it durably, does not mark the product SYNCED, and reports
 *     failure so the bulk cursor does not advance past it. See recordStructureConflicts.
 *
 * Deliberately NOT symmetrical with the create branch: a brand-new IMS row has no structure
 * to protect, so a create takes the WooCommerce type as given.
 */

/**
 * Emitted once per suppressed write, at WARNING. Carries everything needed to find the pair
 * by hand: both ids, the SKU, the IMS type kept and the WC type that was refused. Silence
 * would make the connector look like it agreed with WooCommerce.
 */
function warnImsProductTypePreserved(args: {
  imsProductId: string
  sku: string
  imsType: ProductType
  wcProductId: number | string
  wcType: string | undefined
  suppressedType: string
}): void {
  console.warn('[woocommerce-product-sync] kept IMS product type; connector may not overwrite IMS structure', {
    sku: args.sku,
    imsProductId: args.imsProductId,
    imsType: args.imsType,
    wcProductId: String(args.wcProductId),
    wcType: args.wcType ?? null,
    suppressedType: args.suppressedType,
  })
}

/**
 * The editor's live-row question, asked with the editor's own query (o3d-y89x r2).
 *
 * `getProductTransformBlockers` is what `validateProductStructureChange` runs before it lets
 * an operator change a product's type or parent; the connector performs the SAME two changes
 * (SIMPLE→VARIABLE on the parent branch, SIMPLE→VARIANT + parentId in applyVariations) and
 * used to perform them without asking. Reusing the function rather than restating its five
 * queries is the point: a second copy would drift the moment a new document type is added.
 *
 * Returns the operator-facing summary when the row is live, null when it is clean.
 *
 * `tx` — not the ambient `db` — because this runs inside the write transaction that already
 * holds this SKU's advisory lock, and the answer has to describe the state those locks hold.
 * Callers ask only when a transform is genuinely on the table, so a steady-state re-sync of a
 * 200-variation product still makes zero of these queries.
 */
async function connectorTransformBlockerSummary(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<string | null> {
  const blockers = await getProductTransformBlockers(productId, tx)
  return hasProductTransformBlockers(blockers) ? summarizeTransformBlockers(blockers) : null
}

/**
 * THE BLOCKER QUESTION, ASKED ONCE MORE OVER THE WHOLE SET AS THE TRANSACTION'S LAST ACT
 * (o3d-y89x r4/r5, Codex findings 2 and 1).
 *
 * `PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE` rides in each structural UPDATE, so each of those
 * writes is refused by a blocker committed before ITS OWN snapshot. What that leaves is
 * duration: this transaction can transform a parent row and then spend hundreds of variation
 * writes inside the same transaction before it commits, and a blocker committing anywhere in
 * that stretch is seen by neither the write's predicate nor the pre-check.
 *
 * WHAT THIS ACTUALLY GUARANTEES, STATED TO MATCH THE CODE. The r4 wording claimed the
 * re-assertion shrank the exposure "to one statement boundary". For a single transformed row
 * that was true; for a multi-row transform it was FALSE, and this is the third time on this
 * branch that a stated guarantee outran the code. Asked row by row, the re-assertion is 5N
 * statements and the row it checks first stays exposed across the remaining 5(N-1) — so the
 * window was proportional to the number of transformed rows, which for a first-time adoption of
 * a 200-variation parent is ~1,000 statements, not one. What is true now:
 *
 *   - every transformed row is re-read in the SAME TWO statements, whichever row it is and
 *     however many there are (`findProductsWithTransformBlockers`): one grouped read of the open
 *     transfer lines, then one read of the four arms `PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE`
 *     expresses, filtered over the whole id set. The window is therefore CONSTANT — two
 *     statements — not proportional to N;
 *   - two statements are two snapshots, not one. A blocker committing between them is seen by
 *     the second and not the first, so the transfer arm is answered as of one statement earlier
 *     than the other four;
 *   - it covers ALL FIVE arms, including the open stock-transfer lines the write predicate
 *     cannot express at all, so the transfer arm is no longer the one weak leg;
 *   - it fails CLOSED. There is no graceful second decision available at this point (the writes
 *     are already in the transaction and re-deciding them would mean redoing the import), so it
 *     throws and the whole transaction rolls back. The next attempt's pre-check finds the
 *     blocker in the ordinary way and refuses it properly, with the operator-facing conflict.
 *
 * WHAT IT STILL DOES NOT DO: close the race. A blocker whose transaction commits after these
 * two reads and before this transaction's COMMIT is invisible here, exactly as it is to the
 * predicate. That is write skew and it needs a lock the blocker writers take, or SERIALIZABLE
 * across all of them — neither exists (see PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE). This bounds
 * the window; it does not remove it, and nothing in this file may claim otherwise.
 *
 * AND NEITHER WILL EXIST: o3d-0fok accepted that residual permanently, with the reasoning written
 * out on PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE and in docs/architecture.md. Read that before
 * proposing a lock here — the connector is one of five callers, and a lock only one of them takes
 * is not a lock.
 *
 * The blocked row's operator-facing WHY is read afterwards, one row at a time, because the set
 * query returns membership only. That read is on a path that has already decided to abort, so
 * it widens nothing. If it finds the row clean again — the blocker cleared between the two
 * statements — this still throws: the set query is the decision and a re-read that disagrees is
 * not a licence to commit. The error stays transient, so the retry re-decides against whatever
 * is true then.
 *
 * Costs nothing in the steady state: `transformed` is empty unless this transaction actually
 * moved a row's `type` or `parentId`, which a re-sync of an established catalogue never does.
 */
async function assertTransformedRowsStillTransformable(
  tx: Prisma.TransactionClient,
  transformed: ReadonlyMap<string, string>,
): Promise<void> {
  if (transformed.size === 0) return

  const blocked = await findProductsWithTransformBlockers([...transformed.keys()], tx)
  if (blocked.size === 0) return

  // Report the first row in INSERTION order — the parent before the variations it adopted — so
  // repeated attempts name the same row rather than whichever one a Set happened to yield first.
  const imsProductId = [...transformed.keys()].find((id) => blocked.has(id))!
  const sku = transformed.get(imsProductId)!
  throw new WcProductTransformBlockedError({
    imsProductId,
    sku,
    summary: await connectorTransformBlockerSummary(tx, imsProductId)
      ?? 'a transform blocker was present at the pre-commit re-read and had already cleared when it was itemised',
    phase: 'commit',
  })
}

/**
 * IS THIS ROW PHYSICALLY A PARENT — i.e. do other rows carry its id in `parentId`? — ASKED
 * UNCONDITIONALLY, AS ONE INDEX-SCOPED STATEMENT PER BATCH OF ROWS (o3d-y89x r4/r5/r6, Codex
 * finding 1 in r4, r5 and r6).
 *
 * It cannot be answered from the row's own columns — a row's children are different rows, with
 * different SKUs — and it must not be inferred from `type`, because the shapes it exists to
 * catch are exactly the ones whose type does not admit that they have children. Nothing in the
 * schema enforces that only a VARIABLE row may have children, and the pre-o3d-y89x connector
 * could mint a SIMPLE-with-children row by flattening a VARIABLE without deleting its variants.
 * So the question is unconditional: r4's *conditional* child query is what missed the legacy
 * row in the steady-state re-sync of a WooCommerce `simple` product.
 *
 * WHAT THE QUERY ACTUALLY IS, AND WHAT IT COSTS. r5 folded the question into the row lookup as
 * Prisma's relation `_count`, on the belief that Prisma renders it as a correlated aggregate
 * inside the same statement. IT DOES NOT. Probed against this repo's own checked-in client
 * (Prisma 7.x, `@prisma/adapter-pg`), `include: { _count: { select: { variants: true } } }`
 * renders as
 *
 *     SELECT products.*, COALESCE(aggr._aggr_count_variants, 0)
 *       FROM products
 *       LEFT JOIN (SELECT "parentId", COUNT(*) AS _aggr_count_variants
 *                    FROM products WHERE 1=1 GROUP BY "parentId") aggr
 *              ON products.id = aggr."parentId"
 *      WHERE products.sku = $1
 *
 * The aggregate subquery is UNCORRELATED — the SKU predicate stays on the outer query, and
 * Postgres cannot push a join qual into a grouped subquery — so every lookup aggregates the
 * ENTIRE products table. `EXPLAIN (ANALYZE, BUFFERS)` on the dev catalogue (2,283 rows) gives
 * `Seq Scan on products` + `HashAggregate` over all 2,283 rows, 119 shared buffers, 0.905 ms.
 * One statement, catalogue-sized — and the reconcile runs one transaction per catalogue
 * product, so that is O(N) whole-table scans over an O(N) table. It was strictly worse than
 * the round trip it removed.
 *
 * So the question is its own statement again, but ONE statement per batch of rows, scoped to
 * exactly the ids that batch has in hand:
 *
 *     SELECT "parentId" FROM products WHERE "parentId" IN ($1, ...) GROUP BY "parentId"
 *
 * On the same data: `Bitmap Index Scan on products_parentId_idx` -> `Group`, 7 shared buffers,
 * 0.078 ms. `Product.parentId` is indexed (`@@index([parentId])`) and that index is what it
 * uses, so its cost is bounded by the CHILDREN OF THE ROWS ASKED ABOUT and by nothing else —
 * it does not grow with the catalogue. GROUPED, not selected raw: r4 returned one row per
 * child (a 200-variant parent transferring 200 rows to compute a boolean), this returns at
 * most one row per candidate. And ONE statement per batch, not per row: `applyVariations` asks
 * about all its candidate rows together, so a 200-variation import pays one, not 200.
 *
 * What it does not do is ride along free. The parent branch pays one extra round trip per
 * existing product on a full reconcile. That is the honest price of the correctness, and on
 * the measurement above it is about 1/17th of the buffers and 1/12th of the time of the
 * version that appeared free — before counting that the free version's cost grows with the
 * catalogue and this one's does not.
 *
 * Shared rather than duplicated because the two rules disagreeing is the failure mode: r3 asked
 * the physical question in `refuseVariationAdoption` (a variation may not swallow a parent) and
 * the TYPE question in the parent branch's shape rule, so the identical legacy row was refused
 * by one door and flattened by the other. Both doors now read this one accessor, off a row
 * carried through `withConnectorChildFlags` — a row that never went through it THROWS rather
 * than quietly answering "no children", because "nobody asked" and "genuinely childless" are
 * the exact pair Codex r4 finding 1 was about.
 *
 * IT IS STILL A SELECT, AND IT IS STILL NOT ATOMIC WITH THE WRITES THAT FOLLOW. Codex r4
 * suggested pinning it into the UPDATE as `variants: { none: {} }`; that is not done, and the
 * reason is the same one written out at length on the blocker predicate: a predicate would move
 * the boundary by one statement, not close the race, and the three writers of `Product.parentId`
 * (this sync, the editor, the CSV import) all take per-SKU advisory locks on the CHILD's SKU —
 * never on this row's — so no lock serializes it either. What that residual costs is bounded and
 * self-correcting: a child row appearing between this read and the commit means WooCommerce's
 * simple price lands on a row that has just become a parent, and the NEXT sync of the pairing
 * sees the child and quarantines it. Nothing structural is written on that path, because the
 * paths that DO write structure are the ones this answer refuses.
 */
type ConnectorRowChildFlag = { hasChildren: boolean }

async function withConnectorChildFlags<T extends { id: string }>(
  tx: Prisma.TransactionClient,
  rows: readonly T[],
): Promise<Array<T & ConnectorRowChildFlag>> {
  if (rows.length === 0) return []
  const parentRows = await tx.product.groupBy({
    by: ['parentId'],
    where: { parentId: { in: rows.map((row) => row.id) } },
  })
  const parents = new Set(
    parentRows.map((row) => row.parentId).filter((id): id is string => typeof id === 'string'),
  )
  return rows.map((row) => ({ ...row, hasChildren: parents.has(row.id) }))
}

function imsRowHasChildren(row: { id: string; hasChildren?: boolean }): boolean {
  if (typeof row.hasChildren !== 'boolean') {
    throw new Error(
      `IMS product ${row.id} was read without its child flag, so the connector's structural `
      + 'rules cannot be decided for it. Carry it through `withConnectorChildFlags`.',
    )
  }
  return row.hasChildren
}

/**
 * The durable, operator-facing record of a structural conflict, and its resolution.
 *
 * A `console.warn` is invisible inside the app: every sync of the pair logs it again and
 * nobody ever sees one (o3d-fjqk). This writes the conflict where the exception inbox
 * already looks — `/sync/exceptions` reads QUARANTINED FROM_CONNECTOR Product rows — reusing
 * the same ShoppingSyncLog + QUARANTINED shape the parked WooCommerce refunds use rather
 * than inventing a second mechanism.
 *
 * Three properties matter, and each is a line of code here:
 *
 *   1. DEDUPLICATED. The delete runs on EVERY sync, conflict or not, so a product cannot
 *      accumulate one open row per reconcile run. It is keyed on either side of the pairing
 *      (the IMS row OR the WooCommerce object) so a re-pairing cannot strand the old row.
 *      Both arms are indexed — `[connector, entityType, entityId]` and
 *      `[connector, externalId, createdAt]` — so this stays a BitmapOr of two index scans on
 *      a table that grows by a row per sync, rather than a scan of the whole sync log.
 *   2. SELF-RESOLVING. Because the delete is unconditional, the sync that finally succeeds —
 *      after an operator converts the IMS product or fixes the SKU in WooCommerce — clears
 *      the exception as a side effect of working. There is no "acknowledge" button to click
 *      and therefore no way to acknowledge a conflict that is still live.
 *   3. NOT SYNCED. The SYNCED log row is written only on the clean path. A conflicted
 *      product is not a synced product, and the caller's cursor decision reads that.
 */
const WC_PRODUCT_STRUCTURE_CONFLICT_STATUS = 'QUARANTINED' as const

async function recordStructureConflicts(
  tx: Prisma.TransactionClient,
  args: {
    productId: string
    wcProductId: number
    conflicts: readonly WcProductStructureConflict[],
  },
): Promise<void> {
  await tx.shoppingSyncLog.deleteMany({
    where: {
      connector: 'woocommerce',
      direction: 'FROM_CONNECTOR',
      entityType: 'Product',
      status: WC_PRODUCT_STRUCTURE_CONFLICT_STATUS,
      OR: [{ entityId: args.productId }, { externalId: String(args.wcProductId) }],
    },
  })

  if (args.conflicts.length === 0) {
    await tx.shoppingSyncLog.create({
      data: {
        direction: 'FROM_CONNECTOR',
        status: 'SYNCED',
        entityType: 'Product',
        entityId: args.productId,
        externalId: String(args.wcProductId),
        syncedAt: new Date(),
      },
    })
    return
  }

  await tx.shoppingSyncLog.create({
    data: {
      direction: 'FROM_CONNECTOR',
      status: WC_PRODUCT_STRUCTURE_CONFLICT_STATUS,
      entityType: 'Product',
      entityId: args.productId,
      externalId: String(args.wcProductId),
      errorMessage: summarizeWcProductStructureConflicts(args.conflicts),
      // Same JSON round-trip the TO_CONNECTOR log uses: the structured detail survives for
      // anyone reading the row directly, without the readonly tuple types fighting Prisma's
      // InputJsonValue.
      payload: JSON.parse(JSON.stringify({ reason: 'product_structure_conflict', conflicts: args.conflicts })),
    },
  })
}

const DAY_MS = 24 * 60 * 60_000

/** Which of the products the shop shows as published are switched off again, and which have had their writes for the day. */
async function splitBySwitchOffBound(tx: Prisma.TransactionClient, productIds: string[]): Promise<{ switchOff: string[]; leftPublished: string[] }> {
  if (productIds.length === 0) return { switchOff: [], leftPublished: [] }
  const writes = await tx.activityLog.groupBy({
    by: ['entityId'],
    where: {
      entityType: 'PRODUCT', entityId: { in: productIds },
      action: { in: ['wc_product_status_set', 'wc_product_status_dead_lettered'] },
      createdAt: { gte: new Date(Date.now() - DAY_MS) },
    },
    _count: { _all: true },
  })
  const spent = new Set(writes.filter((row) => row._count._all >= SWITCH_OFF_WRITES_PER_DAY).map((row) => row.entityId))
  return { switchOff: productIds.filter((id) => !spent.has(id)), leftPublished: productIds.filter((id) => spent.has(id)) }
}

async function logPublishedWhileOff(
  products: Array<{ id: string; sku: string; lifecycleStatus: ProductLifecycleStatus; ownLifecycleStatus: ProductLifecycleStatus | null }>,
  leftPublished: ReadonlySet<string>,
): Promise<void> {
  for (const product of products) {
    const status = ownStatusOf(product)
    const is = `${product.sku} is ${status === 'COMPONENT' ? 'a Component' : 'Archived'} in IMS`
    const entry = { entityType: 'PRODUCT' as const, entityId: product.id, tag: 'sync', level: 'WARNING' as const, resolveUser: false }
    if (!leftPublished.has(product.id)) {
      await logActivity({
        ...entry,
        action: status === 'COMPONENT' ? 'component_published_in_shop' : 'archived_published_in_shop',
        description: `${is} but the shop shows it as published, so it is being switched off there again`,
      })
      continue
    }
    // Once a day: every later delivery of the product would say it again.
    const said = await db.activityLog.count({ where: { entityType: 'PRODUCT', entityId: product.id, action: 'published_in_shop_left', createdAt: { gte: new Date(Date.now() - DAY_MS) } } })
    if (said > 0) continue
    await logActivity({
      ...entry,
      action: 'published_in_shop_left',
      description: `${is} and the shop shows it as published again, although IMS has already written its status there ${SWITCH_OFF_WRITES_PER_DAY} times or more in 24 hours (or gave up writing it). It is left published for now. Find what publishes it (a person, or another plugin), and set it to draft in the shop.`,
    })
  }
}

/**
 * Drops a stored conflict that no longer needs an import: the shop says the product is not published, and the IMS row the import
 * would write (found by SKU, as the import finds it) is Archived. False, with nothing changed, whenever that is not plainly so.
 * Decided and stored in one transaction: the row lock holds off a status change until the conflict is gone, and an answer read
 * under earlier shop settings drops nothing (the import then refuses it by the same version).
 */
async function dropArchivedConflict(wcProduct: WcFullProduct, wcProductId: number, readAt: Date, expectedVersion: string): Promise<boolean> {
  if (wcProduct.id !== wcProductId || !wcProduct.status || wcProduct.status === 'publish') return false
  const sku = asTrimmedString(wcProduct.sku)
  if (!sku) return false
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const version = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
    if ((version?.value ?? '0') !== expectedVersion) return false
    const [row] = await tx.$queryRaw<Array<{ lifecycleStatus: string }>>`SELECT "lifecycleStatus"::text AS "lifecycleStatus" FROM products WHERE sku = ${sku} FOR SHARE`
    if (row?.lifecycleStatus !== 'ARCHIVED') return false
    await tx.shoppingSyncLog.deleteMany({
      where: {
        connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'Product',
        status: WC_PRODUCT_STRUCTURE_CONFLICT_STATUS, externalId: String(wcProductId), createdAt: { lt: readAt },
      },
    })
    const { rejected } = await recordPermanentConflictDeltaIn(tx, { add: [], remove: [{ id: wcProductId, at: readAt.toISOString() }], attempted: [], failed: [] })
    // Only an addition can be refused, and this adds nothing; if one ever is, nothing of this is stored.
    if (rejected.length > 0) throw new Error('The list of product conflicts could not be updated.')
    return true
  })
}

export type ManualProductSyncProgress = {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
  productsProcessed: number
  productsImported: number
  productsSkipped: number
  totalProducts: number
  currentPage: number
  totalPages: number
  errors: string[]
  /**
   * Failures that will NEVER clear on their own (o3d-xbt). Kept apart from `errors` because the
   * two want opposite treatment — a transient error is retried by the next run, a permanent
   * conflict is not and needs a person — and because a run whose only failures are permanent is
   * a run that DID finish, and its cursor advances.
   */
  permanentErrors: string[]
  startedAt?: string
  updatedAt?: string
}

type ProductSyncProgressSnapshot = {
  message: string
  processed: number
  synced: number
  skipped: number
  totalProducts: number
  currentPage: number
  totalPages: number
  errors: string[]
  permanentErrors: string[]
}

const INITIAL_MANUAL_PRODUCT_SYNC_PROGRESS: ManualProductSyncProgress = {
  status: 'idle',
  message: '',
  productsProcessed: 0,
  productsImported: 0,
  productsSkipped: 0,
  totalProducts: 0,
  currentPage: 0,
  totalPages: 0,
  errors: [],
  permanentErrors: [],
}

async function saveManualProductSyncProgress(progress: ManualProductSyncProgress) {
  await db.setting.upsert({
    where: { key: MANUAL_PRODUCT_SYNC_JOB_KEY },
    create: { key: MANUAL_PRODUCT_SYNC_JOB_KEY, value: JSON.stringify(progress) },
    update: { value: JSON.stringify(progress) },
  })
}

export async function getManualWcProductSyncProgress(): Promise<ManualProductSyncProgress> {
  const row = await db.setting.findUnique({ where: { key: MANUAL_PRODUCT_SYNC_JOB_KEY } })
  if (!row?.value) return INITIAL_MANUAL_PRODUCT_SYNC_PROGRESS
  try {
    const stored = JSON.parse(row.value) as Partial<ManualProductSyncProgress>
    // A row written before o3d-xbt has no `permanentErrors`, and the type says it always does.
    // Defaulted here rather than at every reader, so nothing downstream reads `undefined.length`.
    return {
      ...INITIAL_MANUAL_PRODUCT_SYNC_PROGRESS,
      ...stored,
      errors: Array.isArray(stored.errors) ? stored.errors : [],
      permanentErrors: Array.isArray(stored.permanentErrors) ? stored.permanentErrors : [],
    }
  } catch {
    return INITIAL_MANUAL_PRODUCT_SYNC_PROGRESS
  }
}

export async function startManualWcProductSync(): Promise<void> {
  const current = await getManualWcProductSyncProgress()
  if (current.status === 'running') {
    const updatedAt = current.updatedAt ? Date.parse(current.updatedAt) : NaN
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt < MANUAL_PRODUCT_SYNC_STALE_MS) return
  }

  const progress: ManualProductSyncProgress = {
    ...INITIAL_MANUAL_PRODUCT_SYNC_PROGRESS,
    status: 'running',
    message: 'Preparing WooCommerce product import...',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await saveManualProductSyncProgress(progress)

  after(() => runManualWcProductSync(progress).catch(async (error) => {
    progress.status = 'error'
    progress.message = error instanceof Error ? error.message : String(error)
    progress.errors = [...progress.errors, progress.message]
    await saveManualProductSyncProgress(progress)
  }))
}

async function runManualWcProductSync(progress: ManualProductSyncProgress) {
  const result = await syncAllWcProducts({
    mode: 'manual_reconcile',
    onProgress: async (snapshot) => {
      progress.status = 'running'
      progress.message = snapshot.message
      progress.productsProcessed = snapshot.processed
      progress.productsImported = snapshot.synced
      progress.productsSkipped = snapshot.skipped
      progress.totalProducts = snapshot.totalProducts
      progress.currentPage = snapshot.currentPage
      progress.totalPages = snapshot.totalPages
      progress.errors = snapshot.errors
      progress.permanentErrors = snapshot.permanentErrors
      progress.updatedAt = new Date().toISOString()
      await saveManualProductSyncProgress(progress)
    },
  })

  progress.status = 'done'
  progress.productsProcessed = Math.max(progress.productsProcessed, result.synced + result.skipped)
  progress.productsImported = result.synced
  progress.productsSkipped = result.skipped
  progress.errors = result.errors
  progress.permanentErrors = result.permanentErrors
  progress.updatedAt = new Date().toISOString()

  // The stated total is taken before the walk; re-attempted blocked products and products created meanwhile are not in it.
  const totalProducts = Math.max(progress.totalProducts, result.synced + result.skipped + result.permanentErrors.length)
  progress.totalProducts = totalProducts
  if (totalProducts > 0) {
    const parts = [`Imported ${result.synced} of ${totalProducts} product(s)`]
    if (result.skipped > 0) parts.push(`${result.skipped} skipped`)
    if (result.errors.length > 0) parts.push(`${result.errors.length} errors`)
    // Named differently from `errors` on purpose: "1 error" invites "run it again", which is the
    // one thing that will never help here (o3d-xbt).
    if (result.permanentErrors.length > 0) {
      parts.push(`${result.permanentErrors.length} blocked (needs an operator)`)
    }
    progress.message = parts.join(' · ')
  } else if (result.errors.length > 0) {
    progress.message = `WooCommerce product import failed: ${result.errors[0]}`
  } else if (result.permanentErrors.length > 0) {
    progress.message = `WooCommerce product import blocked: ${result.permanentErrors[0]}`
  } else {
    progress.message = 'No WooCommerce products found'
  }

  await saveManualProductSyncProgress(progress)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asTrimmedString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

// Trade fields (HS code / country-of-origin / customs description) are owned upstream by
// hs-code-woo, which writes WooCommerce's native customs fields (customs_commodity_code,
// customs_country_of_origin, customs_description; the older pa_* attributes are a per-field
// fallback, see customs-fields.ts). Policy: WC wins when present.
// When WC supplies a differing value we overwrite IMS (so re-classifications/corrections
// propagate); when WC omits the field (native and every fallback) we preserve the existing IMS
// value. The one exception is an EXPLICIT clear (the native key present with null/''), which nulls the IMS value.
// Inputs are expected already-trimmed (see asTrimmedString / toIsoCountryCode at the call
// site); an empty string is treated as absent via truthiness.
export const WC_TRADE_FIELDS = ['hsCode', 'countryOfOrigin', 'customsDescription'] as const
export type WcTradeField = (typeof WC_TRADE_FIELDS)[number]
export type WcTradeSnapshot = Record<WcTradeField, string | null>
export type WcTradeFieldChange = { field: WcTradeField; from: string | null; to: string | null }

/**
 * `cleared` names the fields WooCommerce EXPLICITLY emptied (see extractWcCustomsFields): only those set IMS to null, and
 * only when IMS holds a value. A field that is merely absent or unusable is in neither `incoming` nor `cleared`, so the IMS
 * value is preserved. A usable incoming value always wins over a clear.
 */
export function resolveWcTradeFieldUpdates(
  existing: WcTradeSnapshot,
  incoming: WcTradeSnapshot,
  cleared: readonly WcTradeField[] = [],
): WcTradeFieldChange[] {
  const changes: WcTradeFieldChange[] = []
  for (const field of WC_TRADE_FIELDS) {
    const next = incoming[field]
    // WC value absent/empty -> preserve IMS; present and different -> overwrite; explicitly cleared -> null.
    if (next) {
      if (next !== existing[field]) changes.push({ field, from: existing[field], to: next })
    } else if (cleared.includes(field) && existing[field]) {
      changes.push({ field, from: existing[field], to: null })
    }
  }
  return changes
}

/**
 * Fields a variation clears: the merged value is still empty, nothing present-but-unusable was supplied by the variation
 * OR its parent, and EITHER the VARIATION's own native value is empty and its own cleared-fields meta lists it, OR the
 * parent's cleared-fields meta lists it, the variation held that value by inheritance (`inherited`, what the previous
 * import recorded) AND the variation's own native key is present and empty (`own.nativeEmpty`: WooCommerce's view of an
 * inheriting variation shows the parent's cleared value; an absent key proves nothing). A variation with a value of its own
 * is never touched by a parent clear.
 */
export function resolveVariationCleared(
  own: { cleared: readonly WcTradeField[]; rejected: readonly WcRejectedCustomsValue[]; nativeEmpty?: readonly WcTradeField[] },
  parent: { cleared?: readonly WcTradeField[]; rejected?: readonly WcRejectedCustomsValue[] },
  merged: WcTradeSnapshot,
  inherited: readonly string[] = [],
): WcTradeField[] {
  return WC_TRADE_FIELDS.filter(
    (f) =>
      merged[f] === null
      && !own.rejected.some((r) => r.field === f)
      && !parent.rejected?.some((r) => r.field === f)
      && (own.cleared.includes(f) || (Boolean(parent.cleared?.includes(f)) && inherited.includes(f) && Boolean(own.nativeEmpty?.includes(f)))),
  )
}

/**
 * What the previous import recorded as inherited, with a fallback for a row whose record is empty (a row that predates the
 * record, or never imported with it): a field counts as inherited only when the variation's IMS value equals the PARENT's IMS
 * value as it stood before this import. A recorded list is used as it is.
 */
export function resolveInheritedHistory(
  recorded: readonly string[],
  variationBefore: WcTradeSnapshot,
  parentBefore: WcTradeSnapshot | null,
): string[] {
  if (recorded.length > 0 || !parentBefore) return [...recorded]
  return WC_TRADE_FIELDS.filter((f) => variationBefore[f] !== null && variationBefore[f] === parentBefore[f])
}

/**
 * The customs fields a variation holds by inheritance after this import. WooCommerce's REST view of a variation already
 * carries the parent's native value, so a value equal to the parent's counts as inherited (when the parent is later cleared
 * and the variation still shows a value, it has its own, and the clear rule below never fires). A different value is the
 * variation's own; one neither supplies keeps the previous record while the IMS value is preserved, and is dropped once
 * the field has been cleared.
 */
export function resolveVariationInherited(
  own: WcTradeSnapshot,
  parent: WcTradeSnapshot,
  previous: readonly string[],
  cleared: readonly WcTradeField[],
): WcTradeField[] {
  return WC_TRADE_FIELDS.filter((f) => {
    if (own[f] && own[f] !== parent[f]) return false
    if (parent[f]) return true
    return previous.includes(f) && !cleared.includes(f)
  })
}

/**
 * Operator-facing sentences for customs data WooCommerce supplied that IMS could not use, plus
 * the new-row case where the China default had to be declared because no usable origin existed.
 * Empty when there is nothing to say. Pure: the caller decides where it is recorded.
 */
export function describeWcCustomsWarnings(
  sku: string,
  rejected: readonly WcRejectedCustomsValue[],
  opts: { isNewRow: boolean; resolvedOrigin: string | null },
): string[] {
  const warnings = rejected.map(
    (r) => `${sku}: WooCommerce ${r.field} "${r.value}" is not usable by IMS and was ignored`,
  )
  if (opts.isNewRow && !opts.resolvedOrigin) {
    warnings.push(
      `${sku}: no usable country of origin from WooCommerce; created with the default ${DEFAULT_COUNTRY_OF_ORIGIN}. Correct the product's origin.`,
    )
  }
  return warnings
}

/**
 * The origin provenance an import writes on an existing row (see `Product.countryOfOriginStandIn`). An origin from the shop is real.
 * Without one, a row with nothing recorded that holds the default is settled as the stand-in; anything recorded is left alone.
 */
export function wcOriginProvenance(
  shopOrigin: string | null,
  existing: { countryOfOrigin: string | null; countryOfOriginStandIn: boolean | null },
): { countryOfOriginStandIn?: boolean } {
  if (shopOrigin) return { countryOfOriginStandIn: false }
  if (existing.countryOfOriginStandIn === null && existing.countryOfOrigin === DEFAULT_COUNTRY_OF_ORIGIN) return { countryOfOriginStandIn: true }
  return {}
}

/** Parse a WC numeric-ish value, returning null if empty/NaN. */
function parseNum(val: unknown): number | null {
  const normalized = asTrimmedString(val)
  if (!normalized) return null
  const n = parseFloat(normalized)
  return Number.isNaN(n) ? null : n
}

/**
 * The sale price WooCommerce reported, as an IMS update instruction.
 *   undefined -> the payload did not carry the field (or it is unparseable): leave IMS alone.
 *   null      -> WooCommerce reported an EMPTY sale price (sale removed, or ended by its
 *                scheduled-sale cron): CLEAR salePriceBase, otherwise the next IMS save
 *                pushes the stale discount back to the store.
 *   number    -> the live sale price.
 */
export function resolveWcSalePriceUpdate(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) return undefined
  const normalized = asTrimmedString(raw)
  if (!normalized) return null
  const n = parseFloat(normalized)
  return Number.isNaN(n) ? undefined : n
}

function getFirstImageUrl(images: unknown): string | null {
  if (!Array.isArray(images)) return null
  for (const image of images) {
    if (image && typeof image === 'object' && 'src' in image) {
      const src = asTrimmedString((image as { src?: unknown }).src)
      if (src) return src
    }
  }
  return null
}

/**
 * A wc/v3 VARIATION carries ONE picture as `image` ({id, src, ...}), not an `images` list, so reading `images`
 * alone never found it. A list is still accepted, and wins when present, for payloads that do carry one.
 */
export function getWcVariationImageUrl(variation: { images?: unknown; image?: unknown }): string | null {
  const fromList = getFirstImageUrl(variation.images)
  if (fromList) return fromList
  const { image } = variation
  return image && typeof image === 'object' ? getFirstImageUrl([image]) : null
}

function normalizeAttributeOptions(options: unknown): string[] {
  if (!Array.isArray(options)) return []
  return options
    .map((option) => asTrimmedString(option))
    .filter((option): option is string => Boolean(option))
}

async function snapshotProductSyncContext(): Promise<{
  creds: ConnectorCredentials | null
  syncVersion: string
}> {
  return db.$transaction(async (tx) => {
    // SHARED, not exclusive: this path only READS the settings. The rebind/reset writers
    // take the lock exclusively (app/actions/wc-sync.ts), so shared still blocks them —
    // which is the whole guarantee — while letting concurrent imports proceed.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const rows = await tx.setting.findMany({
      where: {
        key: { in: [...WC_CREDENTIAL_SETTING_KEYS, WC_SETTINGS_VERSION_KEY] },
      },
    })
    const syncVersion = rows.find((row) => row.key === WC_SETTINGS_VERSION_KEY)?.value ?? '0'
    // o3d-ecbj: built by THE credential resolver, shared with getWcCredentials and the
    // stock-sync snapshot, so an import and a stock push can never run under different
    // credentials again.
    const creds: ConnectorCredentials | null = resolveWcCredentialsFromRows(rows)
    return { creds, syncVersion }
  })
}

async function ensureWcSettingsVersionMatches(expectedVersion: string): Promise<{
  ok: true
} | {
  ok: false
  currentVersion: string
}> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const row = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
    const currentVersion = row?.value ?? '0'
    if (currentVersion !== expectedVersion) {
      return { ok: false as const, currentVersion }
    }
    return { ok: true as const }
  })
}

type MappingFailure =
  | { ok: false; reason: 'version_changed' }
  | { ok: false; reason: 'mapping_changed' }
  | { ok: false; reason: 'error'; error: string }

function describeMappingFailure(failure: MappingFailure, sku: string): string {
  switch (failure.reason) {
    case 'version_changed':
      return `WooCommerce settings changed while resolving ${sku}`
    case 'mapping_changed':
      // Another writer claimed this product while we were resolving it against WooCommerce. The
      // push is abandoned rather than overwriting them; the next run reads the winning mapping.
      return `WooCommerce mapping for ${sku} was claimed by another sync while resolving it`
    default:
      return failure.error
  }
}

/**
 * Claim `externalProductId` for a product that had none.
 *
 * Both callers reach here only inside `if (!resolvedId)` — i.e. having read a NULL mapping and
 * then gone to WooCommerce to resolve one. That premise is re-asserted in the write itself
 * (o3d-fsi): the update matches only while the mapping is still null.
 *
 * Without that predicate this is a one-sided race against the import path. If this resolver read
 * null, then blocked behind `updateProductGuardingOwnership`, Postgres would resume this UPDATE
 * after the importer committed and overwrite the id the importer just claimed — leaving a row
 * carrying one WooCommerce object's `parentId`/`type` and another's `externalProductId`. The
 * importer's guard cannot prevent that on its own; the other writer has to stop overwriting.
 */
async function persistMappingIfVersionMatches(
  productId: string,
  externalId: number,
  expectedVersion: string,
): Promise<
  | { ok: true }
  | { ok: false; reason: 'version_changed' }
  | { ok: false; reason: 'mapping_changed' }
  | { ok: false; reason: 'error'; error: string }
> {
  try {
    return await db.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
      const row = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
      const currentVersion = row?.value ?? '0'
      if (currentVersion !== expectedVersion) {
        return { ok: false as const, reason: 'version_changed' as const }
      }
      const { count } = await tx.product.updateMany({
        // Re-affirming the same id is a no-op we still want to succeed; anything else means
        // another writer claimed this product while we were resolving it.
        where: {
          id: productId,
          OR: [{ externalProductId: null }, { externalProductId: BigInt(externalId) }],
        },
        data: { externalProductId: BigInt(externalId) },
      })
      if (count === 0) return { ok: false as const, reason: 'mapping_changed' as const }
      return { ok: true as const }
    })
  } catch (error) {
    return { ok: false as const, reason: 'error' as const, error: String(error) }
  }
}

// ---------------------------------------------------------------------------
// WC → IMS product sync
// ---------------------------------------------------------------------------

/**
 * Import one WooCommerce product (and, for VARIABLE products, all of its
 * variations) into IMS.
 *
 * Ordering contract (o3d-uh2) — the whole point of this function's shape:
 *
 *   1. Everything remote happens FIRST: the category mirror and *every*
 *      variations page are fetched and validated before a single row is
 *      written. A page that fails throws here, while the database is still
 *      untouched.
 *   2. Everything local happens inside ONE transaction: parent, variants,
 *      product options and the SYNCED log commit together or not at all.
 *      Previously the parent was written first and each variations page as it
 *      arrived, so a mid-sync failure left a parent with no variants, or a
 *      parent with a mix of freshly-written and stale variants.
 *   3. That transaction opens with a per-SKU advisory lock, so two workers
 *      importing the same product serialize instead of both taking the create
 *      branch and one dying on a P2002 (see WC_PRODUCT_WRITE_LOCK_NAMESPACE).
 *   4. Only fire-and-forget/audit side effects run after the commit.
 *
 * No HTTP call may move inside the transaction: it holds row locks, and a slow
 * WooCommerce would hold them for the length of the request.
 *
 * `permanent: true` on a failure means re-running this identical payload re-hits the identical
 * conflict, so the caller should acknowledge and report it rather than retry (o3d-gtk; see
 * product-sync-errors.ts for why only barcode/externalProductId qualify).
 *
 * CREDENTIAL-REBIND FENCE (o3d-mlc7). This function now participates in the two-part fence
 * described in sync-lock.ts, which it previously sat outside: it took the per-SKU locks but
 * never WC_SYNC_ADVISORY_LOCK_KEY and never read `wc_settings_version`, so an import carrying
 * store-A data could resume after a rebind/reset and repopulate store-A external ids against
 * store-B credentials. The o3d-fsi ownership guard does not help — it treats a wiped (null)
 * mapping as adoptable, which is exactly what the wipe produces.
 *
 * Four things make that race impossible, and they have to happen in this order:
 *
 *   1. Snapshot the credentials AND the settings version together, under the advisory lock,
 *      BEFORE any remote read.
 *   2. Use those PINNED credentials for every remote read — the variations pages and the
 *      category tree — so one import cannot mix store-A parent data with store-B variations.
 *   3. Take WC_SYNC_ADVISORY_LOCK_KEY as the write transaction's FIRST statement, before the
 *      per-SKU lock ids. A fixed order between the two lock families is what stops them
 *      deadlocking against each other.
 *   4. Re-read the version inside that transaction and abandon the import if it moved — the
 *      same contract stock sync already honours.
 */
type ExcludedVariationCounter = { count: number; skus?: Set<string> }

/** Thrown inside the write transaction to abandon it (nothing has been written yet) when the parent SKU is excluded from the pull. */
/** Thrown inside the import transaction where the pull would CREATE a product from a shop product of another language: nothing is written. */
class WcProductOtherLanguageSignal extends Error {}

class WcProductPullExcludedSignal extends Error {
  constructor() {
    super('WooCommerce product pull: SKU is on the excluded list')
  }
}

export async function syncWcProductToIms(
  wcProduct: WcFullProduct,
  /**
   * The `wc_settings_version` that was current when THIS PAYLOAD was obtained.
   *
   * The payload arrives already fetched, so snapshotting inside this function only fences
   * the variations and the write — a parent page pulled from store A before a rebind would
   * still be written under store-B settings that look perfectly stable from in here (Codex
   * review). Callers that fetched the payload themselves pass the version they fetched it
   * under; a mismatch means the payload is stale and none of it may be written.
   */
  observedVersion?: string,
  /** Collects (normalised) every SKU not created because it is on the pull-exclusion list, whatever this call then returns. */
  skippedSkus?: Set<string>,
  /**
   * For a payload the shop SENT (the product webhook): first apply the page walk's decision for a product that is Archived in IMS and
   * not published in the shop. Conflicts recorded after the change the payload describes are kept, so a late delivery of an old draft
   * cannot drop what a later publish reported; a payload with no readable time drops nothing.
   */
  options?: { skipArchivedUnpublished?: boolean },
): Promise<{ success: boolean; error?: string; permanent?: boolean; /** The parent was not created because its SKU is on the operator's pull-exclusion list. */ excluded?: boolean; /** Variations not created because their SKU is on that list. */ excludedVariations?: number; /** The parent was not created because it is a translation: not of the shop's source language. */ otherLanguage?: boolean; /** Nothing was imported: Archived in IMS and not published in the shop. */ archived?: boolean }> {
  try {
    const sku = asTrimmedString(wcProduct.sku)
    if (!sku) return { success: true } // skip products without SKU
    // The operator's "never create these" list (wc_product_pull_excluded_skus). Read once per product, before the lock set.
    const pullExclusions = await loadWcProductPullExclusions()
    const excludedVariationCounter: ExcludedVariationCounter = { count: 0, skus: skippedSkus }

    // Fence step 1 (o3d-mlc7): credentials and settings version snapshotted TOGETHER under
    // the advisory lock, before a single remote read. Taking them separately would let a
    // rebind slip between the two and pin credentials to the wrong version.
    const { creds: pinnedCreds, syncVersion } = await snapshotProductSyncContext()

    // The payload predates this snapshot. If the version moved in between, it describes the
    // previous store and nothing in it may be written — the same refusal as the write-time
    // check, applied to the one input this function did not fetch itself.
    if (observedVersion !== undefined && observedVersion !== syncVersion) {
      throw new WcSettingsVersionChangedError(observedVersion, syncVersion)
    }

    if (options?.skipArchivedUnpublished) {
      const changedAt = parseWcGmtInstant(wcProduct.date_modified_gmt ?? '').getTime()
      const asOf = new Date(Number.isNaN(changedAt) ? 0 : Math.min(changedAt, Date.now()))
      if (await dropArchivedConflict(wcProduct, wcProduct.id, asOf, syncVersion)) {
        return { success: true, archived: true }
      }
    }

    // A product of another language than the shop's source language is a translation: it is never CREATED in the
    // IMS. What an existing row gets from it is unchanged. A shop without translations sends no language.
    const language = readWcLanguage(wcProduct.lang)
    const otherLanguage = language !== null && language !== await getWcSourceLanguage()

    // --- Shared field extraction ---
    const description = cleanShopDescription(wcProduct.short_description || wcProduct.description)
    const name = cleanShopName(wcProduct.name)
    const salesPriceBase = parseNum(wcProduct.regular_price)
    const salePriceBase = parseNum(wcProduct.sale_price)
    const salePriceUpdate = resolveWcSalePriceUpdate(wcProduct.sale_price)
    const weight = parseNum(wcProduct.weight)
    const depthCm = parseNum(wcProduct.dimensions?.length)   // WC "length" = depth
    const widthCm = parseNum(wcProduct.dimensions?.width)
    const heightCm = parseNum(wcProduct.dimensions?.height)
    const imageUrl = getFirstImageUrl(wcProduct.images)
    const gtin = asTrimmedString(wcProduct.global_unique_id)

    // Customs fields: WooCommerce native fields first, attribute / legacy-meta fallback per field.
    // The description is clamped on the way in (null/blank preserved: "WC omitted it").
    const customs = extractWcCustomsFields(wcProduct)
    const hsCodeAttr = customs.hsCode
    const originIso = customs.countryOfOrigin
    const customsDescriptionAttr = customs.customsDescription
    const customsWarnings: string[] = []

    const hsCodeMirror = readWcHsCodeMirror(wcProduct)
    // The English copy only: a translation never writes the manufacturer fields.
    const labelFields = otherLanguage ? {} : readWcLabelFields(wcProduct.attributes)

    // Product type mapping
    const productType = wcProduct.type === 'variable' ? 'VARIABLE' : 'SIMPLE'

    // Mirror WC's category tree once per sync run (cached) and resolve this product's
    // IMS ProductCategory id — preferring the WC primary category (Yoast / Rank Math)
    // and falling back to the deepest mapped category. Fails open: if the WC categories
    // endpoint is unreachable, leave categoryId untouched.
    const wcCategories = Array.isArray(wcProduct.categories) ? wcProduct.categories : []
    let imsCategoryId: string | null | undefined
    if (wcCategories.length > 0) {
      const mirror = await ensureWcCategoryTreeMirrored(pinnedCreds, syncVersion)
      if (mirror) {
        imsCategoryId = resolveImsCategoryId(wcCategories, wcProduct.meta_data, mirror)
        // Nothing resolved only because a term has no source-language term to stand for it: leave the category alone.
        if (imsCategoryId === null && wcCategories.some((c) => mirror.unmapped?.has(c.id))) imsCategoryId = undefined
      }
    }

    // --- Remote reads: ALL of them, before anything is written (o3d-uh2) ---
    // A variations page that fails throws from here, leaving the catalog untouched.
    const isVariable = wcProduct.type === 'variable' && wcProduct.variations?.length > 0
    // A translation that is not in IMS is not created, so its variations are not read either: a failed read would hold up the pull for nothing.
    if (isVariable && otherLanguage && !isWcProductPullExcluded(pullExclusions, sku) && !(await db.product.findFirst({ where: { sku }, select: { id: true } }))) {
      return { success: true, otherLanguage: true }
    }
    const variations = isVariable ? await fetchAllWcVariations(wcProduct.id, pinnedCreds) : []

    const variationAttrs = Array.isArray(wcProduct.attributes)
      ? wcProduct.attributes.filter((a) => a.variation)
      : []

    // Every SKU this transaction will write (o3d-fsi). Computed out here because the
    // variations are already in hand — the lock set has to be complete BEFORE the first
    // lookup, not discovered as applyVariations walks. Resolved to sorted advisory-lock
    // ids outside the transaction: hashtext is pure, so this needs no snapshot, and the
    // ids (not the SKU strings) are what has to be acquired in a single global order.
    const lockIds = await resolveWcProductWriteLockIds(
      db,
      wcProductWriteLockKeys(
        sku,
        variations.map((v) => asTrimmedString(v.sku)).filter((s): s is string => Boolean(s)),
      ),
    )

    // --- Local writes: all of them, in ONE transaction ---
    const { syncedProductId, syncedSku, customsWarnings: importWarnings, barcodeWarnings, tradeChanges, wasUpdate, structureConflicts, followedParent, publishedRows, leftPublished, queuedSwitchOffs } = await db.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // Fence step 3 (o3d-mlc7): the settings lock comes FIRST, before any per-SKU lock.
        // Both families are taken inside this transaction, so a fixed order between them is
        // what keeps them from deadlocking against each other.
        //
        // SHARED mode matters here. This transaction can run for up to
        // PRODUCT_WRITE_TX_TIMEOUT_MS (60s) on a product with hundreds of variations, and
        // taking the GLOBAL settings key exclusively for that long would serialize every
        // unrelated product import behind it — a contention regression, not a safety gain
        // (Codex review). Imports do not need to exclude each other; the per-SKU locks below
        // already do that. They only need to stop a rebind committing underneath them, and a
        // shared lock does exactly that, because the rebind writers take it exclusively.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${WC_SYNC_ADVISORY_LOCK_KEY})`

        // Fence step 4: with that lock held, the version cannot move under us. If it moved
        // while we were reading WooCommerce, everything in hand describes the OLD store and
        // must not be written — abandon rather than repopulate a wiped mapping.
        const versionRow = await tx.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY } })
        const currentVersion = versionRow?.value ?? '0'
        if (currentVersion !== syncVersion) {
          throw new WcSettingsVersionChangedError(syncVersion, currentVersion)
        }

        // Serialize concurrent syncs touching ANY of these SKUs so the find-then-create
        // below cannot race another WC sync into a P2002, and so two parents sharing a
        // variation SKU cannot both take the create branch (o3d-uh2, o3d-fsi).
        //
        // Acquired one statement at a time, ascending by lock id: that order is the
        // deadlock-freedom argument, and a single set-returning statement would leave the
        // acquisition sequence up to the planner. The extra round trips are proportionate
        // — applyVariations already makes one per variant.
        for (const lockId of lockIds) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_PRODUCT_WRITE_LOCK_NAMESPACE}::int4, ${lockId}::int4)`
        }
        // Every GTIN this transaction may write, at once and before the first row write (lib/products/barcode-lock.ts).
        await lockProductBarcodes(tx, [gtin, ...variations.map((v) => asTrimmedString(v.global_unique_id))])
        const barcodeWarnings: string[] = []
        /** The GTIN to store, or null when another product has its other spelling: the rest of the row is still synced. */
        const storableGtin = async (code: string, productId: string | null, rowSku: string): Promise<string | null> => {
          const twin = await findBarcodeTwin(tx, code, productId)
          if (!twin) return code
          barcodeWarnings.push(`${rowSku}: GTIN not stored, ${barcodeTwinMessage(code, twin)}`)
          return null
        }

        // The child question follows this lookup as its own index-scoped statement: see
        // `withConnectorChildFlags` for why it is unconditional, and for the measurement that
        // says folding it into this lookup as `_count` cost a whole-catalogue aggregate.
        const existingRow = await tx.product.findFirst({ where: { sku } })
        const existing = existingRow
          ? (await withConnectorChildFlags(tx, [existingRow]))[0]
          : null
        // Never reassign a row another WooCommerce object already maps (o3d-fsi): the
        // update branch below overwrites type/parentId/externalProductId. Checked here so a
        // conflict fails BEFORE any write, and re-checked atomically inside the update itself.
        const parentClaimants = new Set([BigInt(wcProduct.id)])
        if (existing) assertWcRowNotClaimedByAnotherWcObject(existing, parentClaimants)
        // The categories before any product row, the order a save and the deletion of a category lock in (lib/products/primary-category-link.ts): the new one and the one the row has now. The variations take
        // the new one and mostly had the old; a second update of a row (the end of a shop-status claim, then the sync's own write) locks its category again.
        await lockTargetCategories(tx, [imsCategoryId, existing?.categoryId])
        // Archived products and Components this delivery shows as published: switched off again after the writes.
        const publishedWhileOff = new Set<string>()
        // The shop decides the OWN status (from the own one, never an inherited one). The parent row is locked first.
        const ownParentStatus = await lockProductStatus(tx, existing?.parentId ?? null)
        const stored = existing ? (await lockOwnStatuses(tx, [existing.id])).get(existing.id) : undefined
        const status = lifecycleFields(
          existing
            ? await ownStatusFromShop(tx, existing.id, {
                shopStatus: wcProduct.status, modifiedGmt: wcProduct.date_modified_gmt, own: stored?.own ?? ownStatusOf(existing), isVariation: false,
              }, stored, publishedWhileOff)
            : deriveLifecycleStatusFromWooStatus(wcProduct.status),
          ownParentStatus,
        )
        const childrenBefore = existing && imsRowHasChildren(existing) && status.lifecycleStatus !== (stored?.shown ?? existing.lifecycleStatus)
          ? await snapshotChildren(tx, existing.id)
          : []

        let productId: string
        let productSku: string
        let changes: WcTradeFieldChange[] = []
        /**
         * ONE decision covering every write whose correctness depends on the row really being
         * the shape WooCommerce described (o3d-y89x r2): the `type` column, the row's own
         * price columns, its variable-only ProductOption rows and its children.
         *
         * r1 guarded only `type`, so a refused adoption still erased the protected row's
         * pricing and gave it variable-only options — the type survived and everything around
         * it was rewritten anyway. Gating them together is what makes a refusal mean the row
         * is left alone.
         *
         * Seeded with the create-branch answer (WooCommerce decides, because a new row has no
         * structure to protect) and replaced below when there is an existing row.
         */
        let parentWrite: ConnectorParentWriteDecision =
          decideConnectorParentWrite({ row: null, incoming: productType, rowHasChildren: false })
        const structureConflicts: WcProductStructureConflict[] = []
        /**
         * Every EXISTING row this transaction structurally transformed — moved `type`, or
         * `parentId`, or both — by IMS product id, carrying its SKU for the message
         * (o3d-y89x r4, Codex finding 2).
         *
         * Collected so the blocker question can be re-asserted once more as this transaction's
         * last act; see `assertTransformedRowsStillTransformable`. Created rows are deliberately
         * absent: a row this transaction inserted cannot have acquired stock or open documents
         * from anyone else.
         */
        const structurallyTransformed = new Map<string, string>()

        if (existing) {
          // o3d-y89x: the row's structural identity is IMS-owned; a connector may not decide
          // it. `type` is therefore omitted from the update entirely on a protected row —
          // omitted, not set to `existing.type`, so the column is never named in the UPDATE at
          // all — while every other field below still applies.
          //
          // Decided in two passes so the live-row query is only paid for when a transform is
          // actually on the table: the first pass answers from the row alone plus the child
          // query, and says whether the editor's question is even relevant.
          //
          // The child question is NOT conditional (o3d-y89x r4, Codex finding 1). Whether this
          // row is physically a parent decides the shape rule in BOTH directions — including the
          // steady-state re-sync of a WooCommerce `simple` product, which is precisely where a
          // legacy SIMPLE-with-children row was being priced and marked SYNCED. It costs no
          // query at all: the count came back with the row above (r5).
          const existingHasChildren = imsRowHasChildren(existing)
          // GTIN — only set if IMS field is currently null/empty.
          const parentBarcode = gtin && !existing.barcode ? await storableGtin(gtin, existing.id, existing.sku) : null
          parentWrite = decideConnectorParentWrite({
            row: existing,
            incoming: productType,
            rowHasChildren: existingHasChildren,
          })
          if (parentWrite.needsTransformBlockerCheck) {
            const transformBlockerSummary = await connectorTransformBlockerSummary(tx, existing.id)
            if (transformBlockerSummary) {
              parentWrite = decideConnectorParentWrite({
                row: existing,
                incoming: productType,
                rowHasChildren: existingHasChildren,
                transformBlockerSummary,
              })
            }
          }

          // Trade fields — hs-code-woo (WC pa_*) is authoritative: overwrite IMS when WC supplies
          // a differing value so re-classifications propagate; preserve IMS when WC omits it.
          // Independent of the structural decision, so it is resolved once even if the write
          // below has to be decided a second time.
          changes = resolveWcTradeFieldUpdates(
            {
              hsCode: existing.hsCode,
              countryOfOrigin: existing.countryOfOrigin,
              customsDescription: existing.customsDescription,
            },
            { hsCode: hsCodeAttr, countryOfOrigin: originIso, customsDescription: customsDescriptionAttr },
            customs.cleared,
          )

          // `images: []` is WooCommerce saying the product has no picture; a payload without the field says nothing.
          const imageRemoved = await releaseRemovedWcImage(tx, existing, Array.isArray(wcProduct.images) && wcProduct.images.length === 0)

          /**
           * The parent row's UPDATE, as a function of the structural decision (o3d-y89x r3).
           *
           * Built here rather than inline because the decision can be reached TWICE: once from
           * the pre-write blocker check, and again if the conditional write below discovers a
           * blocker that appeared in between. Deriving the write from the decision both times is
           * what makes the late refusal produce the identical row the early one would have —
           * rather than a second, hand-maintained "what do we write when it is blocked?" path.
           */
          const buildParentUpdateData = (decision: ConnectorParentWriteDecision): Record<string, unknown> => {
            const updateData: Record<string, unknown> = {
              name,
              description: description || existing.description,
              imageUrl: imageRemoved ? null : imageUrl ?? existing.imageUrl,
              weight: weight ?? existing.weight,
              depthCm: depthCm ?? existing.depthCm,
              widthCm: widthCm ?? existing.widthCm,
              heightCm: heightCm ?? existing.heightCm,
              ...status,
              ...(decision.suppressTypeWrite ? {} : { type: productType }),
              externalProductId: BigInt(wcProduct.id),
            }

            // Prices — only when IMS and WooCommerce AGREE on the row's shape. A variable parent
            // shows min-max from its variants and carries none of its own; a standalone product
            // carries exactly these. On a disagreement neither arm is right, so the columns are
            // left untouched rather than cleared by WooCommerce's refused belief.
            if (decision.wooShapeAgrees) {
              if (productType !== 'VARIABLE') {
                if (salesPriceBase !== null) updateData.salesPriceBase = salesPriceBase
                if (salePriceUpdate !== undefined) updateData.salePriceBase = salePriceUpdate
              } else {
                updateData.salesPriceBase = null
                updateData.salePriceBase = null
              }
            }

            if (parentBarcode) updateData.barcode = parentBarcode

            for (const change of changes) {
              updateData[change.field] = change.to
            }
            Object.assign(updateData, labelFields, wcOriginProvenance(originIso, existing))

            // The WooCommerce tariff codes (pa_us_hs_code, _dutify_hs_codes) follow WooCommerce, a removed code clears; never touches `hsCode`.
            for (const [field, value] of Object.entries(hsCodeMirror)) {
              updateData[field] = value === null && field === 'wcDutifyHsCodes' ? Prisma.DbNull : value
            }

            // Category — link to mirrored IMS category for the deepest WC category
            // referenced by this product. Null: the product has shop categories and the mirror knows none of them (one with no categories leaves this undefined). A product with category links is then left as it is.
            if (imsCategoryId !== undefined) updateData.categoryId = imsCategoryId

            return updateData
          }

          /**
           * Write the parent row under BOTH conditions the decision depends on: the ownership
           * predicate, and — when this write really moves `type` — the editor's live-row
           * predicate, evaluated by Postgres in the same statement (o3d-y89x r3/r4).
           *
           * WHAT THE PREDICATE ACTUALLY BUYS. The pre-check is a SELECT, so its answer is a
           * statement about the past by the time the UPDATE runs. ANDing the predicate into the
           * UPDATE moves the boundary to POSTGRES' snapshot for that statement: a blocker
           * committed before it makes the UPDATE match zero rows, and the transform is
           * re-decided WITH the blocker instead of committed without it — the same refusal,
           * message and quarantine the pre-check produces, just discovered later. It is a
           * fail-closed re-assertion, and that is the whole of it.
           *
           * WHAT IT DOES NOT BUY, precisely — the r3 text claimed this made the connector
           * "exactly as safe as `updateProduct`, and no safer", and that was wrong in both
           * directions (Codex r4 finding 2):
           *
           *   - IT DOES NOT CLOSE THE RACE, FOR ANY ARM. Under READ COMMITTED a blocker
           *     transaction still uncommitted when this UPDATE takes its snapshot, but committed
           *     before THIS transaction commits, is invisible here and this transform is
           *     invisible to it. That is write skew. A predicate cannot see it.
           *   - SERIALIZABLE ON THIS TRANSACTION ALONE WOULD NOT CLOSE IT EITHER. Postgres'
           *     SSI guarantees hold only among transactions that are ALL serializable, and every
           *     blocker writer runs READ COMMITTED, so that remedy is a change to all of them.
           *   - A SHARED LOCK WOULD CLOSE IT, AND THERE IS NONE. The per-SKU advisory locks are
           *     taken only by the `Product.sku` writers (this sync, the editor, the CSV import);
           *     no stock receipt, allocation or document writer takes any lock this transaction
           *     contends on. Inventing a product-scoped lock here would be worse than useless —
           *     it is only sound once every blocker writer takes it too.
           *   - OPEN STOCK TRANSFER LINES ARE NOT IN THE PREDICATE AT ALL. `StockTransferLine`
           *     carries no FK to Product by design, so Prisma has no relation to filter through.
           *     That arm is answered by the pre-check SELECT, one statement earlier than the
           *     other four.
           *
           * SO THE RESIDUAL IS NARROWED, NOT REMOVED, and it is narrowed twice: here, to this
           * statement's snapshot, and again by `assertTransformedRowsStillTransformable` as the
           * transaction's last act — without which the exposure would run from this statement
           * through potentially hundreds of variation writes to COMMIT. What survives both is
           * genuine write skew: a blocker committing after that final re-read and before this
           * transaction commits. The editor carries the same residual, from the same cause; the
           * connector's is narrower by one statement on four arms and equal on the fifth.
           * Neither is race-free and neither may claim to be.
           */
          const writeParentRow = async (decision: ConnectorParentWriteDecision) => {
            const updateData = buildParentUpdateData(decision)
            // o3d-4kfh r7 (Codex finding 2): CAPTURED BEFORE THE WRITE. `existing` is the
            // pre-update snapshot, and the mutation is defined by the pair (what it was, what it
            // is becoming) — reading `existing.type` after the update makes the answer depend on
            // whether the write path happened to mutate the object in place, which is not a
            // property to rely on.
            const kitnessMutation = {
              kind: 'kitness' as const,
              currentType: existing.type,
              // Read from `updateData.type`, NOT from the locally computed `productType`, so this
              // composes with o3d-y89x, which stops the connector DOWNGRADING an IMS KIT/BOM.
              // When that guard leaves the existing type in place, `nextType === existing.type`,
              // `componentGraphMutationAffectsFulfillment` is false and the bump is a no-op that
              // reads nothing. With the allow-list as it stands that is EVERY connector write —
              // see the note on the bump below.
              nextType: (updateData.type as ProductType | undefined) ?? existing.type,
            }
            await updateProductGuardingOwnership(tx, existing, parentClaimants, updateData, {
              requireTransformable: decision.writeTransformsRow,
            })
            // Recorded once the write has landed, and only when it MOVED `type` (r4).
            if (decision.writeTransformsRow) structurallyTransformed.set(existing.id, existing.sku)
            // A CONNECTOR TYPE WRITE IS A COMPONENT-GRAPH MUTATION LIKE ANY OTHER, AND MUST MOVE
            // THE VERSION.
            //
            // `OrderAllocation.fulfillmentGraphVersion` is what tells commitment and dispatch that
            // a row was expanded from a recipe that no longer exists. Every other writer of a
            // product's KIT-ness — the editor (app/actions/products.ts) and the CSV import
            // (app/actions/import.ts) — bumps it, for this product and every KIT above it, in the
            // same transaction as the write.
            //
            // WITH THE o3d-y89x ALLOW-LIST IN PLACE THIS IS CURRENTLY ALWAYS A NO-OP, AND IS KEPT
            // DELIBERATELY. `productType` is only ever SIMPLE or VARIABLE and the only existing
            // type the connector may overwrite is SIMPLE, so every pair it can still write is
            // leaf-to-leaf and `componentGraphMutationAffectsFulfillment` is false. Widening
            // `CONNECTOR_TRANSFORMABLE_TYPES` by one entry brings the flip back, and a graph write
            // with no bump is exactly the silent corruption o3d-4kfh closed — so the wiring stays,
            // and tests/products/component-graph-edit-guard.test.ts pins it as a mutation site.
            //
            // No in-flight blocker check here on purpose: the connector is not an interactive
            // editor and has no operator to refuse to. Refusing would strand the import (and its
            // retries) behind sales work it cannot influence; the CAS handles the consequence
            // correctly by refusing the affected orders' commitments with an actionable
            // "re-allocate" instead.
            await bumpFulfillmentGraphVersions(tx, existing.id, kitnessMutation)
          }

          try {
            await writeParentRow(parentWrite)
          } catch (e) {
            if (!(e instanceof WcProductTransformBlockedError)) throw e
            // The blocker appeared between the check and the write. Decide again WITH it — the
            // identical second pass the pre-check takes — so the outcome does not depend on WHEN
            // the blocker arrived. `writeTransformsRow` is false on the new decision (the type
            // write is now suppressed), so the retry no longer asks for the transform and cannot
            // loop; the non-structural fields still apply, exactly as they do when the blocker was
            // there all along.
            parentWrite = decideConnectorParentWrite({
              row: existing,
              incoming: productType,
              rowHasChildren: existingHasChildren,
              transformBlockerSummary: e.summary,
            })
            await writeParentRow(parentWrite)
          }

          if (parentWrite.suppressTypeWrite) {
            warnImsProductTypePreserved({
              imsProductId: existing.id,
              sku: existing.sku,
              imsType: existing.type,
              wcProductId: wcProduct.id,
              wcType: wcProduct.type,
              suppressedType: productType,
            })
          }

          // `sku` is never in updateData — the row is resolved BY sku — so the pre-update values
          // are still current, and re-reading only to learn what we already know costs a round trip.
          productId = existing.id
          productSku = existing.sku
        } else {
          // The pull never CREATES an excluded product (its variations are never reached); an existing row took the branch above and is still updated.
          if (isWcProductPullExcluded(pullExclusions, sku)) {
            skippedSkus?.add(normaliseExcludedSku(sku))
            throw new WcProductPullExcludedSignal()
          }
          if (otherLanguage) throw new WcProductOtherLanguageSignal()
          const created = await tx.product.create({
            data: {
              sku,
              name,
              description: description || null,
              imageUrl,
              barcode: gtin ? await storableGtin(gtin, null, sku) : gtin,
              weight,
              depthCm,
              widthCm,
              heightCm,
              salesPriceBase: productType === 'VARIABLE' ? null : salesPriceBase,
              salePriceBase: productType === 'VARIABLE' ? null : salePriceBase,
              ...status,
              type: productType,
              hsCode: hsCodeAttr,
              wcUsHsCode: hsCodeMirror.wcUsHsCode ?? null,
              ...(hsCodeMirror.wcDutifyHsCodes ? { wcDutifyHsCodes: hsCodeMirror.wcDutifyHsCodes } : {}),
              countryOfOrigin: originIso ?? DEFAULT_COUNTRY_OF_ORIGIN,
              countryOfOriginStandIn: !originIso,
              ...labelFields,
              customsDescription: customsDescriptionAttr,
              externalProductId: BigInt(wcProduct.id),
              categoryId: imsCategoryId ?? null,
            },
          })
          productId = created.id
          productSku = created.sku
        }

        // --- Variations (VARIABLE products) — already fetched, just applied here ---
        //
        // Skipped when the parent row did NOT end up VARIABLE (o3d-y89x). applyVariations
        // writes `parentId` on every child, and IMS only accepts a VARIABLE product as a
        // parent (validateProductStructureChange). Attaching children to a row we have just
        // decided stays a KIT, a VARIANT or a NON_INVENTORY would swap one corruption for
        // another — children pointing at a non-variable parent.
        //
        // Leaving them out is the lesser of the two, but it is NOT free: those WooCommerce
        // variations now exist nowhere in IMS, and order import resolves lines by SKU, so
        // each one becomes an order line with no product and no inventory allocation. That
        // is a conflict, not a silent skip — hence the durable record below and the failure
        // this function returns.
        //
        // ONE PREDICATE, BOTH DIRECTIONS (o3d-y89x r3, Codex finding 1). This used to read
        // `isVariable && parentWrite.parentRoleRefusal`, which asks "did the INCOMING payload
        // want a parent it could not have?" — and so could only ever see one of the two ways
        // the systems disagree. The other way round, an IMS VARIABLE row paired with a
        // WooCommerce `simple` product, took the `else` arm, wrote neither the type (the
        // allow-list protects VARIABLE) nor the price (`wooShapeAgrees` is false, correctly),
        // left the IMS variants standing, and was recorded as a clean SYNCED sync that advanced
        // the cursor. Reading BOTH off `wooShapeAgrees` is what makes the two cases one rule:
        // disagreement about "is this row a variable parent" is exactly the set of states in
        // which parent-level WooCommerce data went unapplied.
        //
        // Note what still takes the quiet path, and must: an IMS KIT or BOM paired with a
        // WooCommerce `simple` product AGREES — neither side claims a parent, WooCommerce never
        // contradicted the composition, and nothing went unapplied. That is the ordinary bundle
        // pairing, and turning it into an inbox row would bury the real conflicts under it.
        const archivedMoves = new Set<string>()
        if (!parentWrite.wooShapeAgrees) {
          const refusal = parentWrite.parentRoleRefusal
          structureConflicts.push(
            isVariable && refusal
              ? {
                kind: 'variations_not_imported',
                sku: productSku,
                imsProductId: productId,
                imsType: parentWrite.effectiveType,
                wcObjectId: String(wcProduct.id),
                detail: `WooCommerce product ${wcProduct.id} ("${productSku}") is variable with `
                  + `${variations.length} variation(s), but ${refusal.detail} `
                  + `None of its variations were imported. ${refusal.remedy}`,
              }
              : {
                kind: 'parent_shape_not_applied',
                sku: productSku,
                imsProductId: productId,
                imsType: parentWrite.effectiveType,
                wcObjectId: String(wcProduct.id),
                detail: describeParentShapeNotApplied({
                  wcProductId: String(wcProduct.id),
                  sku: productSku,
                  imsProductId: productId,
                  imsType: parentWrite.effectiveType,
                  parentRoleRefusal: refusal,
                }),
              },
          )
        } else if (isVariable) {
          structureConflicts.push(
            ...await applyVariations(
              tx, variations, productId, name, imsCategoryId, structurallyTransformed, customs,
              customsWarnings,
              existing
                ? { hsCode: existing.hsCode ?? null, countryOfOrigin: existing.countryOfOrigin ?? null, customsDescription: existing.customsDescription ?? null }
                : null,
              pullExclusions,
              excludedVariationCounter,
              storableGtin,
              publishedWhileOff,
              otherLanguage,
              archivedMoves,
            ),
          )
        }

        // Variations the payload did not write (IMS-only, excluded, refused) follow the parent too.
        let followedParent: StatusChange[] = []
        if (childrenBefore.length > 0) {
          await rederiveChildren(tx, productId)
          followedParent = await changesSince(tx, childrenBefore)
          for (const change of followedParent) if (change.from === 'ARCHIVED' || change.to === 'ARCHIVED') archivedMoves.add(change.id)
        }
        await queueWmsDiscontinueSync(tx, [...archivedMoves], { warehouse: true })

        // --- Product options (variation attributes) ---
        //
        // Gated on the SAME decision as the children (o3d-y89x r2). These rows are the parent
        // half of a variable product — the UI only shows them for a VARIABLE row — so writing
        // them onto a row we just refused to make a parent left a KIT carrying options for
        // variants that were never imported, re-applied on every retry.
        if (parentWrite.canBeVariableParent) {
          await applyProductOptions(tx, productId, variationAttrs)
        }

        // SYNCED on the clean path, a deduplicated exception-inbox row otherwise — and in
        // BOTH cases any previously recorded conflict for this pairing is cleared, so a
        // resolved conflict leaves the inbox by itself.
        await recordStructureConflicts(tx, {
          productId,
          wcProductId: wcProduct.id,
          conflicts: structureConflicts,
        })

        // The hub copy of the product's content (descriptions, picture references), written beside the row it
        // describes and only when a field really changed. Read-side: nothing here reaches WooCommerce.
        await storeWcProductContent(tx, productId, wcProduct)

        // LAST, so it sees as much of the concurrent world as this transaction ever can.
        await assertTransformedRowsStillTransformable(tx, structurallyTransformed)

        customsWarnings.unshift(
          ...describeWcCustomsWarnings(productSku, customs.rejected, {
            isNewRow: !existing,
            resolvedOrigin: originIso,
          }),
        )

        const { switchOff, leftPublished } = await splitBySwitchOffBound(tx, [...publishedWhileOff])
        // A variation that has had its writes is not queued again through its parent either.
        const queued = await queueShopStatusSync(tx, switchOff, new Set(leftPublished))
        // Only the products the shop showed as published: queueing a parent also queues its own Archived or Component variations.
        const named = [...queued.filter((id) => publishedWhileOff.has(id)), ...leftPublished]
        const publishedRows = named.length === 0 ? [] : await tx.product.findMany({ where: { id: { in: named } }, select: { id: true, sku: true, lifecycleStatus: true, ownLifecycleStatus: true } })

        return {
          publishedRows,
          leftPublished,
          queuedSwitchOffs: queued,
          syncedProductId: productId,
          syncedSku: productSku,
          customsWarnings,
          barcodeWarnings,
          tradeChanges: changes,
          wasUpdate: Boolean(existing),
          structureConflicts,
          followedParent,
        }
      },
      { timeout: PRODUCT_WRITE_TX_TIMEOUT_MS, maxWait: PRODUCT_WRITE_TX_MAX_WAIT_MS },
    )

    // --- Post-commit side effects (never roll back, never fail the import) ---

    // If WC changed the classification-relevant fields, drop the stale HS-code proposal so the
    // sweep re-classifies (6igm.5/.7). Fire-and-forget (not after() — this runs in non-request
    // sync/cron contexts too); never affects the import result.
    if (wasUpdate) {
      void invalidateStaleHsProposal(syncedProductId).catch((err) => console.error(err))
    }
    // Every way into this import (webhook, cron, admin or `sync` action) may queue the warehouse.
    await runStatusChangeSideEffects(followedParent, { warehouse: true })
    await logPublishedWhileOff(publishedRows, new Set(leftPublished))
    await kickShopStatusSync(queuedSwitchOffs)

    // Customs values IMS could not use (and a defaulted origin on a new row): a durable WARNING the
    // operator can see, never a failure of the import. logActivity swallows its own errors.
    if (importWarnings.length > 0) {
      await logActivity({
        entityType: 'PRODUCT',
        entityId: syncedProductId,
        action: 'wc_customs_value_unusable',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce customs data needs attention: ${importWarnings.slice(0, 10).join('; ')}${importWarnings.length > 10 ? `; +${importWarnings.length - 10} more` : ''}`,
        resolveUser: false,
      })
    }

    if (barcodeWarnings.length > 0) {
      await logActivity({
        entityType: 'PRODUCT',
        entityId: syncedProductId,
        action: 'wc_gtin_conflict',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce GTIN not stored: ${barcodeWarnings.slice(0, 10).join('; ')}${barcodeWarnings.length > 10 ? `; +${barcodeWarnings.length - 10} more` : ''}`,
        resolveUser: false,
      })
    }

    // Audit trail when hs-code-woo overwrote IMS trade fields (bhdm.2). logActivity
    // swallows its own errors, so running it after the commit cannot strand a
    // committed import behind a FAILED log.
    if (tradeChanges.length > 0) {
      await logActivity({
        entityType: 'PRODUCT',
        entityId: syncedProductId,
        action: 'wc_trade_fields_updated',
        tag: 'sync',
        description: `WC trade fields updated on ${syncedSku}: ${tradeChanges
          .map((c) => `${c.field} ${c.from ?? '∅'}→${c.to ?? '∅ (cleared in WooCommerce)'}`)
          .join(', ')}`,
      })
    }

    // An unresolved structural conflict is NOT a successful sync (o3d-y89x / o3d-fjqk).
    //
    // The parent row's own fields committed above — a kit paired with a WooCommerce product
    // must keep receiving price and status updates — but WooCommerce objects went unapplied,
    // so this is reported as a failure. Three things follow from that, and all three are the
    // point:
    //
    //   - syncAllWcProducts pushes it into `result.errors`, and the cursor is only advanced
    //     after a fully clean run. So the reconcile does not step past a product whose
    //     children were never imported; it re-attempts it every run until it is resolved.
    //   - the webhook path acknowledges it (permanent) and logs at ERROR, instead of retrying
    //     ~24 times into the dead-letter queue. It IS deterministic: re-delivering the same
    //     payload against the same catalogue reaches the same refusal, so retrying tells
    //     nobody anything the first attempt did not.
    //   - the exception inbox row written inside the transaction is the operator's copy.
    //
    // No FAILED sync-log row is written here — the QUARANTINED row above IS the record, and
    // a second row per run would make the inbox count the same conflict repeatedly.
    if (structureConflicts.length > 0) {
      const summary = summarizeWcProductStructureConflicts(structureConflicts)
      await logActivity({
        entityType: 'PRODUCT',
        entityId: syncedProductId,
        action: 'wc_product_structure_conflict',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce product sync could not apply structure to ${syncedSku}: ${summary}`,
        resolveUser: false,
      })
      return { success: false, error: summary, permanent: true }
    }

    return { success: true, ...(excludedVariationCounter.count > 0 ? { excludedVariations: excludedVariationCounter.count } : {}) }
  } catch (e) {
    if (e instanceof WcProductPullExcludedSignal) return { success: true, excluded: true }
    if (e instanceof WcProductOtherLanguageSignal) return { success: true, otherLanguage: true }
    const permanent = isPermanentProductSyncConflict(e)
    await db.shoppingSyncLog.create({
      data: {
        direction: 'FROM_CONNECTOR',
        status: 'FAILED',
        entityType: 'Product',
        externalId: String(wcProduct.id),
        // Prefix the permanent ones so the sync-log view distinguishes "will never succeed,
        // needs an operator" from "retrying" without re-parsing the Prisma error (o3d-gtk).
        errorMessage: permanent ? `PERMANENT_CONFLICT: ${String(e)}` : String(e),
        syncedAt: new Date(),
      },
    })
    return { success: false, error: String(e), permanent }
  }
}

// ---------------------------------------------------------------------------
// Variation sync helpers
//
// Deliberately split in two (o3d-uh2): fetchAllWcVariations does the remote work
// and must complete before the write transaction opens; applyVariations does the
// local work and must run inside it. Merging them again would either put HTTP
// inside a lock-holding transaction or reintroduce page-by-page partial writes.
// ---------------------------------------------------------------------------

/**
 * The page size this walk ASKS FOR. 100 is the most the WooCommerce REST API will serve.
 *
 * A REQUEST, NOT A GRANT — the same rule `fetchAllWcRefundsForOrder` is built on. A store is free
 * to answer with fewer (a `rest_post_per_page` filter, a security plugin shedding load, a proxy
 * trimming a response) and does so with its own page size and no error, so nothing below may be
 * inferred from this number.
 */
export const WC_VARIATION_PAGE_SIZE = 100

/**
 * The smallest page size a WooCommerce install is realistically going to grant: the core default
 * for a collection asked with no `per_page` at all. Used only to size the page ceiling, so that
 * the largest SUPPORTED product can still be walked against the stingiest plausible store.
 */
const WC_MIN_GRANTED_PAGE_SIZE = 10

/**
 * The largest variable product this sync SUPPORTS (o3d-jcx).
 *
 * Derived from PRODUCT_WRITE_TX_TIMEOUT_MS, not from what the fetch could hold. Inside that one
 * transaction each variation costs an advisory-lock acquisition plus one to four sequential
 * statements, so THE COUNT THAT FITS THE WRITE BUDGET IS THE COUNT THAT MAY BE FETCHED.
 * Prefetching more would only guarantee a rollback after the parent row lock and every earlier
 * variation row lock had been held for most of a minute — which is worse than the page-by-page
 * behaviour o3d-uh2 replaced, and is why this issue exists.
 *
 * Raising it means raising the transaction budget with it, and measuring;
 * `tests/wc-variation-fetch-budget.test.ts` pins the relationship so it cannot be raised alone.
 */
export const MAX_WC_VARIATIONS_PER_PRODUCT = 1_000

/**
 * A hard ceiling on one product's walk, because the walk does not end on `totalPages` (below) and
 * a store that ignores `page` would otherwise be asked forever.
 *
 * Sized so it can never refuse a product that is inside the ITEM limit: enough requests to collect
 * MAX_WC_VARIATIONS_PER_PRODUCT even against a store granting only WC_MIN_GRANTED_PAGE_SIZE rows a
 * page, plus the empty page that ends the walk. Reaching it therefore says something about the
 * STORE, not about the product, which is why it is transient.
 */
export const MAX_WC_VARIATION_PAGES =
  Math.ceil(MAX_WC_VARIATIONS_PER_PRODUCT / WC_MIN_GRANTED_PAGE_SIZE) + 1

/**
 * Wall-clock ceiling on the whole variations prefetch (o3d-jcx).
 *
 * The count limit alone does not bound TIME: the page ceiling at the per-request timeout is hours,
 * far longer than the webhook inbox's stale-processing window — so a slow store could have its item
 * reclaimed by a second worker while the first was still fetching, and both would then contend on
 * the same SKU advisory locks while each reclaim burned an attempt toward the dead-letter cap.
 *
 * The issue offered "add a heartbeat or extend the claim while fetching". This takes the third
 * option — bound the work BELOW the reclaim window — and makes the relationship an asserted
 * invariant rather than a hope: see `tests/wc-variation-fetch-budget.test.ts`. A real heartbeat is
 * still the right answer if this budget ever has to rise; the pattern to copy is
 * `lib/connectors/mintsoft/sync/stock-sync.ts`. wms-connector-boundary-ok: o3d-xnwu: prose pointer to
 * the heartbeat pattern worth copying if this budget rises; no WMS connector behaviour is reached
 * from the WooCommerce product sync.
 *
 * Checked BETWEEN pages, so one in-flight request may overshoot it — that is the
 * "+ WC_REQUEST_TIMEOUT_MS" term in the invariant.
 *
 * AND IT HAS TO COVER THE PAGE CEILING, WHICH IS THE RELATIONSHIP NOTHING USED TO STATE (o3d-xnwu,
 * Codex LOW). The two variation ceilings are sized against DIFFERENT worst cases —
 * MAX_WC_VARIATIONS_PER_PRODUCT against the write transaction, MAX_WC_VARIATION_PAGES against the
 * stingiest page size a store grants — and neither was ever compared to this one. Put together they
 * describe a real product: the largest SUPPORTED product against the stingiest SUPPORTED store
 * needs MAX_WC_VARIATION_PAGES (101) round trips, and every one of them has to fit inside this
 * budget or the walk throws the transient above. Transient means retried; retried means the same
 * 101 requests against the same slow store; so a product on the wrong side of that line RETRIES FOR
 * EVER, makes no progress, and produces no operator-facing signal at all — the throw is a webhook
 * item failure, not a "this product cannot be imported" line.
 *
 * WC_VARIATION_PAGE_LATENCY_ALLOWANCE_MS below names the per-request allowance this budget implies,
 * and tests/wc-variation-fetch-budget.test.ts asserts it is a plausible one. Raising either ceiling
 * without raising this budget fails there rather than in production.
 */
export const WC_VARIATION_FETCH_BUDGET_MS = 5 * 60_000

/**
 * The per-round-trip time this budget leaves when the walk actually needs its whole page ceiling.
 *
 * Derived, not chosen — it exists so the relationship between the three constants is a value
 * something can assert about rather than a division somebody has to notice. If it drops below what
 * a WooCommerce variations page plausibly takes, the largest supported product on the stingiest
 * supported store can never be imported and will retry silently for ever.
 */
export const WC_VARIATION_PAGE_LATENCY_ALLOWANCE_MS =
  WC_VARIATION_FETCH_BUDGET_MS / MAX_WC_VARIATION_PAGES

/**
 * How many SKUs go into one `WHERE sku IN (...)` (o3d-jcx).
 *
 * The lookup ran unchunked over every variation SKU, inside a transaction already holding the
 * parent row lock and every per-SKU advisory lock. Chunking bounds the statement's parameter count
 * and its planning cost; it weakens nothing, because the locks are held for the whole transaction
 * either way and the reads are therefore repeatable across the chunks.
 */
export const WC_VARIATION_SKU_LOOKUP_CHUNK = 200

/**
 * Fetch EVERY variation of a WC parent, or throw.
 *
 * Nothing is written here, so a failure on any page (first or last) leaves the
 * catalog exactly as it was. Propagating instead of swallowing is o3d-q1w: the
 * parent sync then records FAILED, writes no SYNCED log, and neither the webhook
 * nor the bulk cursor advances, so the reconcile re-attempts.
 *
 * BOUNDED, AND IT NEVER INFERS AN ENDING FROM WHAT THE HEADERS SAY (o3d-jcx). The previous version
 * looped `while (page <= totalPages)` and retained every page in one array with no page, item or
 * time limit:
 *
 *   - an absurd or growing `x-wp-totalpages` kept the loop running and the array growing until the
 *     worker ran out of memory, or until the write transaction it fed could not finish inside
 *     PRODUCT_WRITE_TX_TIMEOUT_MS and rolled back — repeatedly, each time after holding the parent
 *     lock for most of a minute;
 *   - an UNREADABLE `x-wp-totalpages` ended the walk after page one and returned that as the
 *     complete variation set. `wcFetch` parsed the header with `parseInt(header ?? '1')`, and
 *     `parseInt('')` is NaN, and `page <= NaN` is false. A store sending an empty header therefore
 *     had every variable product imported down to its first hundred variations, silently;
 *   - nothing bounded elapsed time, so a slow store could outlive the inbox claim on the very item
 *     it was processing and have a second worker reclaim and duplicate the whole fetch.
 *
 * WHAT ENDS THE WALK is the rule `fetchAllWcRefundsForOrder` established (o3d-okbd), not
 * re-derived here:
 *
 *   - `x-wp-totalpages` CANNOT end it. A store that never sends the header is indistinguishable
 *     from one reporting a single page: both arrive as 1. Ending on that number takes "the store
 *     said nothing" for "the store said there is no more".
 *   - A SHORT PAGE CANNOT end it either. `per_page` is a request, not a grant, so against a store
 *     that caps below it EVERY page is short and the walk would stop after the first one.
 *   - AN EMPTY PAGE ENDS IT. A page with nothing on it lies past the end of the collection, so
 *     everything the collection holds is already banked. It is the only unconditional proof of an
 *     ending available to a client, and it costs exactly one extra request.
 *
 * WHAT IT REFUSES, AND WITH WHICH CLASSIFICATION. Every incomplete outcome throws — this function
 * is all-or-nothing by construction, and applying half a product's variations while reporting
 * success is the silent incompleteness the rest of this connector exists to refuse.
 *
 *   - MORE THAN MAX_WC_VARIATIONS_PER_PRODUCT: `WcVariationLimitExceededError`, PERMANENT. It is a
 *     property of the product, so re-reading it reaches the same count and 24 retries into the
 *     dead-letter queue tell the operator nothing the first attempt did not.
 *   - The page ceiling, the time budget, a page that is entirely rows already read, a page the
 *     store served short of what it says it holds: TRANSIENT. Each is a property of the STORE or
 *     of the moment, and a later run can legitimately succeed.
 *
 * WHAT IT TOLERATES, AND SAYS OUT LOUD. WooCommerce paginates a LIVE list by POSITION, so a
 * variation created mid-walk pushes a row already read onto the next page. Rows are therefore keyed
 * by variation id rather than appended: a re-served row costs one dedupe instead of a duplicate
 * write inside the transaction. That direction of motion can only over-read, never under-read, so
 * it is logged rather than refused. The opposite motion — a variation DELETED behind the cursor —
 * shifts every later row up one and hands the row that was going to open the next page to nobody;
 * no arithmetic over a single walk can see it, because the stated total drops by exactly as much
 * as the walk collects. The cost is bounded: `applyVariations` only upserts, so a row missed this
 * way is "not updated this run" and the reconcile picks it up.
 */
async function fetchAllWcVariations(
  wcParentId: number,
  creds: ConnectorCredentials | null,
  now: () => number = Date.now,
): Promise<WcVariation[]> {
  const deadline = now() + WC_VARIATION_FETCH_BUDGET_MS
  // Keyed by variation id, not appended: WooCommerce serves a live list by position, so the same
  // row can arrive on two pages.
  const byId = new Map<number, WcVariation>()
  let duplicates = 0
  // The SMALLEST count the store stated anywhere in this walk, or null if it never stated one — a
  // store that omits `x-wp-total` arrives here as 0, and an unreadable one as WC_PAGINATION_UNKNOWN;
  // neither is a claim about anything. The minimum is used so a variation CREATED mid-walk raises
  // the claim on a later page without turning a complete read into a refusal.
  let statedTotal: number | null = null

  for (let page = 1; page <= MAX_WC_VARIATION_PAGES; page += 1) {
    if (page > 1 && now() >= deadline) {
      // TRANSIENT on purpose: a slow store recovers, and the alternative — running past the inbox's
      // stale-processing window — hands the same item to a second worker.
      throw new Error(
        `Fetching variations for WC product ${wcParentId} exceeded its ${WC_VARIATION_FETCH_BUDGET_MS}ms `
        + `budget after ${page - 1} page(s) and ${byId.size} variation(s); refusing to keep a claimed `
        + 'webhook item in flight past the inbox reclaim window. Nothing was written and it will be retried. '
        // The signal the retry loop otherwise never gives (o3d-xnwu, Codex LOW). Transient means the
        // same walk runs again against the same store, so if the store is simply slower than
        // WC_VARIATION_PAGE_LATENCY_ALLOWANCE_MS per page this never succeeds and nothing else says so.
        + `The budget allows about ${Math.round(WC_VARIATION_PAGE_LATENCY_ALLOWANCE_MS)}ms per request across `
        + `the ${MAX_WC_VARIATION_PAGES}-page ceiling; if this product keeps failing here the store is `
        + 'serving variation pages more slowly than that, and the budget (or the store) has to change — '
        + 'retrying alone will not clear it.',
      )
    }

    // PINNED credentials, not ambient (o3d-mlc7): resolving them per page let a rebind
    // mid-import pair store-A parent data with store-B variations in one transaction.
    const { data, totalItems, error } = await wcFetch(
      `/products/${wcParentId}/variations`,
      { per_page: String(WC_VARIATION_PAGE_SIZE), page: String(page) },
      creds,
    )
    if (error) {
      throw new Error(
        `Failed to fetch variations for WC product ${wcParentId} (page ${page}): ${error}`,
      )
    }
    if (!Array.isArray(data)) {
      throw new Error(
        `WooCommerce returned a non-list variations page for product ${wcParentId} (page ${page}); `
        + 'refusing to import it.',
      )
    }
    if (totalItems > 0 && totalItems !== WC_PAGINATION_UNKNOWN) {
      statedTotal = statedTotal === null ? totalItems : Math.min(statedTotal, totalItems)
    }

    const batch = data as WcVariation[]
    const sizeBefore = byId.size
    for (const variation of batch) {
      if (byId.has(variation.id)) duplicates += 1
      byId.set(variation.id, variation)
    }
    if (byId.size > MAX_WC_VARIATIONS_PER_PRODUCT) {
      throw new WcVariationLimitExceededError({
        wcParentId, limit: MAX_WC_VARIATIONS_PER_PRODUCT, observed: byId.size,
      })
    }

    // THE ONLY PROOF OF AN ENDING. Checked after banking, so the empty page itself contributes
    // nothing, and before advancing, so a product with no variations costs exactly one request.
    if (batch.length === 0) {
      if (statedTotal !== null && byId.size < statedTotal) {
        // Pages cut out of the middle of the collection: the walk terminated cleanly and every page
        // looked normal, but the store served fewer rows than it says the product has. Deletions
        // mid-walk do NOT reach here — they lower the stated total by exactly what they cost the
        // walk — so this is evidence of a trimmed response, not of a moving list.
        throw new Error(
          `WooCommerce says WC product ${wcParentId} has ${statedTotal} variation(s) but the walk `
          + `collected only ${byId.size} across ${page} page(s). Refusing to import a partial variation `
          + 'list as if it were whole; nothing was written and it will be retried.',
        )
      }
      if (duplicates > 0) {
        // Not fatal — deduping by id is the right resolution, and this direction of motion can only
        // over-read — but it is evidence the list moved between requests, so it is said out loud
        // rather than absorbed silently.
        console.warn(
          `[woocommerce-product-sync] WC product ${wcParentId}: ${duplicates} variation(s) were served on `
          + 'more than one page; the list changed while it was being read. Deduplicated by variation id.',
        )
      }
      return [...byId.values()]
    }

    if (byId.size === sizeBefore) {
      // A full page of rows already banked. Either the store is ignoring `page` and re-serving the
      // same rows, or the list shifted back a whole page; neither will end on an empty page, and
      // continuing would spend the remaining page budget learning that. TRANSIENT — it describes
      // the store, not the product.
      throw new Error(
        `WooCommerce served WC product ${wcParentId} a page ${page} of ${batch.length} variation(s) that `
        + 'were all already read, so the walk is not advancing — the store may be ignoring the `page` '
        + `parameter. Stopped with ${byId.size} variation(s) collected; nothing was written.`,
      )
    }
  }

  // The walk never reached an empty page. Reported as an incomplete READ rather than passed off as
  // the end of the collection, and transient: the ceiling is sized so no product inside the item
  // limit can reach it against any plausible page size.
  throw new Error(
    `The variation list for WC product ${wcParentId} did not end within ${MAX_WC_VARIATION_PAGES} pages `
    + `(${byId.size} variation(s) collected). Refusing to treat a truncated list as the whole product; `
    + 'nothing was written and it will be retried.',
  )
}

/**
 * Apply `data` to `row` ONLY while its WooCommerce mapping is still one this payload may write
 * (o3d-fsi). Zero rows updated means someone reassigned it in between: an ownership conflict.
 *
 * The plain read-then-check-then-update is a TOCTOU. `assertWcRowNotClaimedByAnotherWcObject`
 * decides on a snapshot, and the SKU advisory lock only excludes other WooCommerce IMPORTS —
 * `persistMappingIfVersionMatches` and the stock-sync mapping path write `externalProductId`
 * under a DIFFERENT lock. Either could reassign the row between the read and the write, after
 * which the stale check still passes and this transaction overwrites `parentId` and
 * `externalProductId` anyway. The exposure grows down the variation loop, because every prior
 * iteration awaits its own writes.
 *
 * Folding the predicate into the UPDATE closes that window without asking every other writer to
 * join the SKU-lock protocol: the row-level lock the update takes is what makes the check and
 * the write one step.
 */
async function updateProductGuardingOwnership(
  tx: Prisma.TransactionClient,
  row: { id: string; sku: string; externalProductId?: bigint | number | string | null },
  claimants: ReadonlySet<bigint>,
  data: Record<string, unknown>,
  /**
   * Set when this write actually TRANSFORMS the row — moves `type`, or `parentId`, the pair
   * `validateProductStructureChange` refuses on a live row (o3d-y89x r3, Codex finding 2).
   *
   * The blocker predicate then rides in the same statement as the ownership predicate, so the
   * answer is Postgres', taken at the instant of the write, rather than ours from a SELECT that
   * has since gone stale. Deliberately OFF for a non-transforming write: an ordinary re-sync of
   * a product that has stock and open orders is not a transform and must keep applying.
   */
  options: { requireTransformable?: boolean } = {},
): Promise<void> {
  const write = leaveLinkedUncleared(data, data.categoryId === undefined ? [] : await readPrimaryCategories(tx, [row.id], [data.categoryId]))
  const { count } = await tx.product.updateMany({
    where: {
      id: row.id,
      OR: [{ externalProductId: null }, { externalProductId: { in: [...claimants] } }],
      ...(options.requireTransformable ? PRODUCT_TRANSFORM_BLOCKER_FREE_WHERE : {}),
    },
    data: write.data,
  })
  if (count > 0) {
    await movePrimaryCategories(tx, write.before)
    return
  }

  // Re-read so the error names the claimant that actually won the race rather than the stale one.
  const current = await tx.product.findUnique({
    where: { id: row.id },
    select: { id: true, sku: true, externalProductId: true },
  })

  // The row is GONE — deleted concurrently, not claimed by anyone. Reporting that as an ownership
  // conflict would be doubly wrong: the message would tell an operator to resolve a duplicate SKU
  // that does not exist, and o3d-gtk classifies ownership conflicts as PERMANENT.
  //
  // Throwing a plain error instead puts this in the TRANSIENT bucket, which is where a deletion
  // race belongs. Be precise about what that buys today: the product webhook currently returns
  // HTTP 200 for transient failures too, so nothing retries yet either way — o3d-i0y (PR #551) is
  // what turns the transient branch into a retryable 5xx. This classification is what makes the
  // case retry once that lands, and stops it being permanently acked in the meantime.
  if (!current) {
    throw new Error(
      `IMS product ${row.id} (SKU "${row.sku}") disappeared while importing it; retrying`,
    )
  }

  assertWcRowNotClaimedByAnotherWcObject(current, claimants)

  // Ownership is intact, so if the write ALSO asked to be transformable, the blocker predicate
  // is the remaining candidate — a blocker committed between the check and this statement.
  // Diagnosed after ownership on purpose: ownership is the older and more serious condition,
  // and reporting "the product went live" for a row another WooCommerce object has stolen would
  // send the operator after the wrong thing.
  if (options.requireTransformable) {
    const summary = await connectorTransformBlockerSummary(tx, row.id)
    if (summary) {
      throw new WcProductTransformBlockedError({ imsProductId: row.id, sku: row.sku, summary })
    }
  }

  // NOTHING EXPLAINS THE ZERO ROWS ANY MORE (o3d-y89x r4, Codex finding 3).
  //
  // The row is here, this payload still owns it, and no blocker remains. Every predicate in the
  // statement has been re-evaluated and they all pass now — so whatever refused the write has
  // already cleared. A blocker that appeared for the UPDATE's snapshot and was gone by these
  // SELECTs is enough (stock moving 0 -> 5 -> 0), as is a mapping reassigned and reassigned back.
  //
  // This used to fall through to `WcSkuOwnershipConflictError`, which was wrong twice: it named
  // an ownership conflict that `assertWcRowNotClaimedByAnotherWcObject` had just DISPROVED — so
  // the message told the operator to resolve a duplicate WooCommerce SKU that does not exist,
  // quoting `externalProductId` as the rival claimant when it is null or one of our own ids —
  // and o3d-gtk classifies those PERMANENT, so the webhook was acknowledged and the product
  // stranded on a condition that had already fixed itself.
  //
  // A cause that can no longer be observed may not be attributed to the wrong cause, and a
  // transient condition may not produce a terminal verdict. So this is its own transient error:
  // the transaction still rolls back (no retry loop here — the predicates are Postgres', not
  // ours to spin on), but the delivery is retried from the top and can legitimately succeed.
  throw new WcProductWriteRaceError({ imsProductId: row.id, sku: row.sku })
}

/**
 * Write already-fetched variations inside the caller's transaction.
 *
 * Returns the variations it REFUSED to apply (o3d-h2cz). Refusing is deliberately not the
 * same as throwing: an ownership conflict aborts the whole import because it can also hit
 * the parent row, where there is nothing to skip, whereas a structurally incompatible
 * variation is one row out of potentially hundreds. Skipping it keeps every healthy sibling
 * updated, and the returned conflict is what stops the sync being reported as clean.
 */
async function applyVariations(
  tx: Prisma.TransactionClient,
  variations: WcVariation[],
  imsParentId: string,
  parentName: string,
  // Variants inherit the parent product's resolved category. Only a real (non-null)
  // category is applied — a variant's category is never cleared by inheritance, even
  // if the parent currently resolves to no category (matches the backfill's policy).
  parentCategoryId: string | null | undefined,
  /**
   * The caller's set of rows this transaction has structurally transformed, id -> SKU
   * (o3d-y89x r4). Adoption moves `parentId` and, for a SIMPLE row, `type`, so every adopted
   * EXISTING row belongs in it — that is what makes the caller's pre-commit re-assertion cover
   * the variation door as well as the parent one. Written into rather than returned because the
   * return value is already the conflict list, and a row must be recorded the moment its write
   * lands, not once the loop finishes.
   */
  structurallyTransformed: Map<string, string>,
  /**
   * The parent's customs fields (already extracted). A variation's own REST values inherit the
   * parent's in view context, but a payload that omits them (older WooCommerce, an attribute-only
   * store, a legacy-description meta that lives on the parent) falls back to these per field.
   */
  parentCustoms: WcCustomsFields & { cleared?: readonly WcTradeField[]; rejected?: readonly WcRejectedCustomsValue[] },
  /** Collects customs warnings (unusable WC values, defaulted origin) for the caller to record. */
  customsWarnings: string[],
  /** The parent's IMS customs values BEFORE this import wrote them (null for a parent created by it): the fallback that decides what a variation with no inheritance record held. */
  parentImsBefore: WcTradeSnapshot | null,
  /** The operator's pull-exclusion list: a variation on it is never CREATED (an existing row is still updated). */
  pullExclusions: WcProductPullExclusions,
  /** Counts the variations skipped by that list, for the caller's per-run line. */
  excludedVariationCounter: ExcludedVariationCounter,
  /** The variation's GTIN, or null (and a warning) when another product has its other spelling. */
  storableGtin: (code: string, productId: string | null, rowSku: string) => Promise<string | null>,
  /** Archived products and Components this delivery shows as published (lib/products/shop-status.ts). */
  publishedWhileOff: Set<string>,
  /** The parent is a translation: none of its variations is created (an existing row is still updated). */
  otherLanguage: boolean,
  /** Collects the existing rows whose shown status this import moved to or from Archived (the warehouse's discontinued mark follows it). */
  archivedMoves: Set<string>,
): Promise<WcProductStructureConflict[]> {
  const conflicts: WcProductStructureConflict[] = []
  const variationContent: Array<{ productId: string; source: Parameters<typeof storeWcProductContent>[2] }> = []
  const entries = variations
    .map((v) => ({ v, sku: asTrimmedString(v.sku) }))
    .filter((entry): entry is { v: WcVariation; sku: string } => Boolean(entry.sku)) // skip variations without SKU
  if (entries.length === 0) return conflicts

  // One lookup for all variant SKUs rather than one per variant. This runs inside a
  // transaction holding row locks, so every saved round trip shortens the lock hold.
  //
  // Which of those candidate rows are themselves parents (o3d-h2cz) is asked through the same
  // accessor the parent branch's shape rule uses (o3d-y89x r4/r5/r6), and asked ONCE for the whole
  // candidate set: `WHERE parentId IN (candidates) GROUP BY parentId` returns at most one row per
  // candidate, off the `parentId` index. r4 asked it per row and returned one row per child —
  // hundreds of rows for a high-variation catalogue, read only to compute a boolean per candidate.
  //
  // CHUNKED (o3d-jcx). It ran unchunked over every variation SKU, so a large product built one
  // enormous parameter list inside a transaction that already holds the parent row lock and every
  // per-SKU advisory lock. Chunking bounds the statement without weakening anything: the locks are
  // held for the whole transaction either way, so the reads are repeatable across the chunks.
  // Deduped first — WooCommerce permits one SKU on several variations of a parent, and asking for
  // the same SKU twice only makes the list longer.
  const lookupSkus = [...new Set(entries.map((entry) => entry.sku))]
  const loadSkuChunk = (skus: string[]) =>
    tx.product.findMany({ where: { sku: { in: skus } } }).then((rows) => withConnectorChildFlags(tx, rows))
  const existingRows: Awaited<ReturnType<typeof loadSkuChunk>> = []
  for (let start = 0; start < lookupSkus.length; start += WC_VARIATION_SKU_LOOKUP_CHUNK) {
    existingRows.push(...await loadSkuChunk(lookupSkus.slice(start, start + WC_VARIATION_SKU_LOOKUP_CHUNK)))
  }
  const existingBySku = new Map(existingRows.map((row) => [row.sku, row]))
  // The parent row (written, so locked, by the caller), then the variations in one statement in id order.
  const parentStatus = await lockProductStatus(tx, imsParentId)
  const storedStatuses = await lockOwnStatuses(tx, existingRows.map((row) => row.id))

  // Every WC variation id this payload maps to each SKU (o3d-fsi). WC permits one SKU on
  // several variations of a parent, and the sync has always resolved that last-one-wins —
  // so after an import the surviving row carries the LAST duplicate's id. Checking a row
  // against only the variation currently being applied would then reject it on the very
  // next re-sync: the first duplicate would find a row mapped to its sibling. Accepting
  // the whole group keeps the quirk tolerated across repeated syncs, while still refusing
  // any id that is not in this payload at all.
  const claimantsBySku = new Map<string, Set<bigint>>()
  for (const { v, sku } of entries) {
    const claimants = claimantsBySku.get(sku) ?? new Set<bigint>()
    claimants.add(BigInt(v.id))
    claimantsBySku.set(sku, claimants)
  }

  for (const { v, sku } of entries) {
    // Build variant name: parent name + attribute values
    const attrSuffix = Array.isArray(v.attributes)
      ? v.attributes
        .map((a) => cleanShopName(a.option))
        .filter(Boolean)
        .join(' / ')
      : ''
    const variantName = attrSuffix ? `${parentName} — ${attrSuffix}` : parentName

    const description = cleanShopDescription(v.description)
    const salesPriceBase = parseNum(v.regular_price)
    const salePriceBase = parseNum(v.sale_price)
    const salePriceUpdate = resolveWcSalePriceUpdate(v.sale_price)
    const weight = parseNum(v.weight)
    const depthCm = parseNum(v.dimensions?.length)
    const widthCm = parseNum(v.dimensions?.width)
    const heightCm = parseNum(v.dimensions?.height)
    const imageUrl = getWcVariationImageUrl(v)
    const gtin = asTrimmedString(v.global_unique_id)
    const ownCustoms = extractWcCustomsFields(v)
    const variantCustoms: WcTradeSnapshot = {
      hsCode: ownCustoms.hsCode ?? parentCustoms.hsCode,
      countryOfOrigin: ownCustoms.countryOfOrigin ?? parentCustoms.countryOfOrigin,
      customsDescription: ownCustoms.customsDescription ?? parentCustoms.customsDescription,
    }

    // Cleared when the variation itself is explicitly emptied, or when the parent is explicitly cleared and the variation held
    // that value by inheritance (recorded on the previous import). Nothing inherited may still fill the field, and a variation
    // with a value of its own is never cleared by its parent.
    const existing = existingBySku.get(sku)
    const inheritedBefore = resolveInheritedHistory(
      existing?.customsInherited ?? [],
      { hsCode: existing?.hsCode ?? null, countryOfOrigin: existing?.countryOfOrigin ?? null, customsDescription: existing?.customsDescription ?? null },
      parentImsBefore,
    )
    const variantCleared = resolveVariationCleared(ownCustoms, parentCustoms, variantCustoms, inheritedBefore)
    const variantInherited = resolveVariationInherited(ownCustoms, parentCustoms, inheritedBefore, variantCleared)
    customsWarnings.push(
      ...describeWcCustomsWarnings(sku, ownCustoms.rejected, {
        isNewRow: !existing,
        resolvedOrigin: variantCustoms.countryOfOrigin,
      }),
    )

    if (existing) {
      // The update below rewrites type/parentId/externalProductId, so refuse a row a
      // different WC object already owns instead of reparenting it (o3d-fsi). Checked here so
      // the conflict is raised before any write, then re-checked atomically inside the update.
      const claimants = claimantsBySku.get(sku) ?? new Set([BigInt(v.id)])
      assertWcRowNotClaimedByAnotherWcObject(existing, claimants)

      // A SKU match is evidence of identity, not proof of it (o3d-h2cz). The ownership check
      // above only asks whether ANOTHER WooCommerce object owns the row and passes an unmapped
      // one straight through — that is the initial-import takeover path. So an IMS-native row
      // that merely shares a SKU was silently reparented and remapped, which the o3d-y89x type
      // guard did not stop: it suppressed the `type` write and let `parentId` through.
      const adoptionTransformsRow = connectorVariationAdoptionChangesStructure({ row: existing, imsParentId })
      let refusal = refuseVariationAdoption({
        row: existing,
        imsParentId,
        rowHasChildren: imsRowHasChildren(existing),
      })
      // The editor's live-row gate, on the connector's other transforming path (o3d-y89x r2).
      // Adoption writes `parentId` and — for a SIMPLE row — `type`, which is exactly the pair
      // validateProductStructureChange refuses to change on a product with stock, reservations
      // or open documents. Asked LAST and only when the adoption really would transform the
      // row, so the steady-state re-sync of an existing variation pays nothing and a row
      // already refused above is never queried at all.
      if (refusal === null && adoptionTransformsRow) {
        const transformBlockerSummary = await connectorTransformBlockerSummary(tx, existing.id)
        if (transformBlockerSummary) {
          refusal = refuseVariationAdoption({
            row: existing,
            imsParentId,
            rowHasChildren: imsRowHasChildren(existing),
            transformBlockerSummary,
          })
        }
      }
      /** One shape for both the early refusal and the one the write itself discovers. */
      const refusalConflict = (reason: VariationAdoptionRefusal): WcProductStructureConflict => ({
        kind: 'variation_row_refused',
        sku,
        imsProductId: existing.id,
        imsType: existing.type,
        wcObjectId: String(v.id),
        detail: `WooCommerce variation ${v.id} matched SKU "${sku}", but ${reason.detail} `
          + 'The variation was not imported.',
      })

      if (refusal) {
        conflicts.push(refusalConflict(refusal))
        continue
      }

      // Same rule as the parent branch (o3d-y89x): a WC variation may not flatten a protected
      // IMS type into a VARIANT. For KIT/BOM this is not even a conflict — a KIT or BOM sitting
      // under a VARIABLE parent is a first-class IMS shape (a "bundle variant";
      // canTypeHaveVariableParent admits VARIANT, KIT and BOM), so `parentId` and everything
      // else still apply and only the type write is dropped. The types for which it WOULD be a
      // conflict never get here — refuseVariationAdoption has already turned them away.
      const preserveType = isConnectorTypeWriteSuppressed(existing.type, 'VARIANT')
      if (preserveType) {
        warnImsProductTypePreserved({
          imsProductId: existing.id,
          sku: existing.sku,
          imsType: existing.type,
          wcProductId: v.id,
          wcType: 'variation',
          suppressedType: 'VARIANT',
        })
      }

      // `image: null` is WooCommerce saying the variation has no picture; a payload without the field says nothing.
      const imageRemoved = await releaseRemovedWcImage(tx, existing, v.image === null && imageUrl === null)
      const updateData: Record<string, unknown> = {
        name: variantName,
        description: description || existing.description,
        imageUrl: imageRemoved ? null : imageUrl ?? existing.imageUrl,
        weight: weight ?? existing.weight,
        depthCm: depthCm ?? existing.depthCm,
        widthCm: widthCm ?? existing.widthCm,
        heightCm: heightCm ?? existing.heightCm,
        ...lifecycleFields(
          // A row an earlier sibling with the same SKU wrote carries its new status; otherwise the locked one.
          await ownStatusFromShop(tx, existing.id, { shopStatus: v.status, modifiedGmt: v.date_modified_gmt, own: storedStatuses.get(existing.id)?.own ?? ownStatusOf(existing), isVariation: true }, storedStatuses.get(existing.id), publishedWhileOff),
          parentStatus,
        ),
        ...(preserveType ? {} : { type: 'VARIANT' }),
        parentId: imsParentId,
        externalProductId: BigInt(v.id),
      }
      if (parentCategoryId != null) updateData.categoryId = parentCategoryId
      if (salesPriceBase !== null) updateData.salesPriceBase = salesPriceBase
      if (salePriceUpdate !== undefined) updateData.salePriceBase = salePriceUpdate
      if (gtin && !existing.barcode) {
        const storable = await storableGtin(gtin, existing.id, existing.sku)
        if (storable) updateData.barcode = storable
      }
      // Same policy as the parent: a WC value replaces a differing IMS one, an absent one never clears it.
      for (const change of resolveWcTradeFieldUpdates(
        {
          hsCode: existing.hsCode ?? null,
          countryOfOrigin: existing.countryOfOrigin ?? null,
          customsDescription: existing.customsDescription ?? null,
        },
        variantCustoms,
        variantCleared,
      )) {
        updateData[change.field] = change.to
      }
      updateData.customsInherited = variantInherited
      Object.assign(updateData, otherLanguage ? {} : readWcLabelFields(v.attributes), wcOriginProvenance(variantCustoms.countryOfOrigin, existing))

      // o3d-4kfh r7 (Codex finding 2): the VARIATION path writes a type too — `VARIANT`, over
      // whatever the IMS row was. An IMS KIT whose SKU is adopted as a WC variation is the same
      // corruption by the other door, so it takes the same bump. Same composition rule as the
      // parent branch: the type is read out of `updateData`, so a preservation guard landing there
      // turns this into a no-op rather than fighting it. Captured BEFORE the write for the same
      // reason as the parent branch.
      const kitnessMutation = {
        kind: 'kitness' as const,
        currentType: existing.type,
        nextType: (updateData.type as ProductType | undefined) ?? existing.type,
      }
      try {
        // The adoption's live-row condition, re-asserted by the write itself (o3d-y89x r3,
        // Codex finding 2). Adoption sets `parentId` and — for a SIMPLE row — `type`, the exact
        // pair the editor refuses on a live row, so the same predicate that guards the parent
        // branch guards this one. Requested only when the adoption really transforms the row, so
        // the steady-state re-sync of a 200-variation product still pays nothing.
        await updateProductGuardingOwnership(tx, existing, claimants, updateData, {
          requireTransformable: adoptionTransformsRow,
        })
      } catch (e) {
        if (!(e instanceof WcProductTransformBlockedError)) throw e
        // A blocker appeared between the check and the write. This path has a natural, already
        // correct answer that the parent branch does not: a refused variation is SKIPPED and
        // reported, one row out of potentially hundreds. So re-decide with the summary and take
        // exactly the refusal the pre-check would have taken.
        const late = refuseVariationAdoption({
          row: existing,
          imsParentId,
          rowHasChildren: imsRowHasChildren(existing),
          transformBlockerSummary: e.summary,
        })
        // `late` is non-null by construction — the three structural checks passed above, so the
        // summary is the only remaining arm — but the fallback keeps a future reordering of
        // those checks from turning a refusal into a silent skip.
        conflicts.push(refusalConflict(late ?? {
          reason: 'transform_blocked',
          detail: `IMS product ${existing.id} (SKU "${existing.sku}") became live while it was being `
            + `adopted as a variation of ${imsParentId} (${e.summary}).`,
        }))
        continue
      }
      // The adoption landed; same rule as the parent branch (r4).
      if (adoptionTransformsRow) structurallyTransformed.set(existing.id, existing.sku)
      await bumpFulfillmentGraphVersions(tx, existing.id, kitnessMutation)
      const shownBefore = storedStatuses.get(existing.id)?.shown ?? existing.lifecycleStatus
      if (updateData.lifecycleStatus !== shownBefore && (updateData.lifecycleStatus === 'ARCHIVED' || shownBefore === 'ARCHIVED')) archivedMoves.add(existing.id)
      variationContent.push({ productId: existing.id, source: v })
      // Reflect the FULL applied update, not just the new mapping. A later sibling sharing this
      // SKU builds its `?? existing.x` fallbacks from this row; caching the pre-update values
      // would write the first sibling's fresh description/image straight back out again.
      existingBySku.set(sku, { ...existing, ...updateData } as typeof existing)
    } else {
      // Under a parent of another language (see syncWcProductToIms): a translation's variation is not created.
      if (otherLanguage) continue
      if (isWcProductPullExcluded(pullExclusions, sku)) {
        excludedVariationCounter.count++
        excludedVariationCounter.skus?.add(normaliseExcludedSku(sku))
        continue
      }
      const created = await tx.product.create({
        data: {
          sku,
          name: variantName,
          description: description || null,
          imageUrl,
          barcode: gtin ? await storableGtin(gtin, null, sku) : gtin,
          weight,
          depthCm,
          widthCm,
          heightCm,
          salesPriceBase,
          salePriceBase,
          ...lifecycleFields(deriveLifecycleStatusFromWooStatus(v.status), parentStatus),
          type: 'VARIANT',
          parentId: imsParentId,
          ...(await giftCardMarkForNewVariation(tx, imsParentId, true)).data,
          ...(parentCategoryId != null ? { categoryId: parentCategoryId } : {}),
          externalProductId: BigInt(v.id),
          hsCode: variantCustoms.hsCode,
          // Mirrors the parent's create: the China default only when WooCommerce supplies no origin.
          countryOfOrigin: variantCustoms.countryOfOrigin ?? DEFAULT_COUNTRY_OF_ORIGIN,
          countryOfOriginStandIn: !variantCustoms.countryOfOrigin,
          ...readWcLabelFields(v.attributes),
          customsDescription: variantCustoms.customsDescription,
          customsInherited: variantInherited,
        },
      })
      // WC can repeat a SKU across variations of one parent; keep the map authoritative
      // so the duplicate updates the row we just created instead of colliding on it.
      //
      // The child flag is stated, not queried: a row this transaction inserted a statement ago
      // has no children, and nothing may re-derive it from the type. Stating it is also what
      // keeps `imsRowHasChildren` free to throw on a row that was never asked (r5).
      existingBySku.set(sku, { ...created, hasChildren: false })
      variationContent.push({ productId: created.id, source: v })
    }
  }

  // One read for every variation's content row, one write per CHANGED one (was two serial round trips per variation inside the import transaction).
  await storeWcVariationContentBatch(tx, variationContent)
  return conflicts
}

/** Write the parent's variation attributes as ProductOptions, inside the caller's transaction. */
async function applyProductOptions(
  tx: Prisma.TransactionClient,
  productId: string,
  variationAttrs: NonNullable<WcFullProduct['attributes']>,
) {
  for (const attr of variationAttrs) {
    const shopName = asTrimmedString(attr.name)
    const attrName = cleanShopName(shopName)
    const optionValues = normalizeAttributeOptions(attr.options).map(cleanShopName).filter(Boolean)
    if (!shopName || !attrName || optionValues.length === 0) continue
    // The option's name is its key: a row stored under the shop's encoded spelling is renamed (or dropped where both exist), never doubled.
    if (shopName !== attrName) {
      const clean = await tx.productOption.findUnique({ where: { productId_name: { productId, name: attrName } }, select: { id: true } })
      if (clean) await tx.productOption.deleteMany({ where: { productId, name: shopName } })
      else await tx.productOption.updateMany({ where: { productId, name: shopName }, data: { name: attrName } })
    }
    await tx.productOption.upsert({
      where: {
        productId_name: { productId, name: attrName },
      },
      create: {
        productId,
        name: attrName,
        values: optionValues.join(','),
        sortOrder: attr.position,
      },
      update: {
        values: optionValues.join(','),
        sortOrder: attr.position,
      },
    })
  }
}

// ---------------------------------------------------------------------------
// IMS → WC product push
// ---------------------------------------------------------------------------

/**
 * What IMS sends WooCommerce when a product is pushed: name, prices and barcode. NEVER content, and NEVER status.
 *
 * `woocommerce/product.status` (product-status-jobs.ts) is the only writer of a shop status. A push that also sent one
 * could draft an archived product before that job ran, so IMS would not know the draft was its own, and could publish a
 * product somebody had drafted by hand.
 *
 * Descriptions and pictures are authored in WooCommerce and flow Woo -> IMS -> the warehouse; IMS holds a copy and
 * must not answer the storefront with it. This payload used to carry `description`, which IMS fills from the
 * storefront's SHORT description (falling back to the long one) and WooCommerce takes as the LONG one, so an
 * operator's product edit overwrote the storefront's long description with its short text. It is gone; a test pins
 * that no content key can come back.
 */
export function buildImsToWcProductPayload(product: {
  name: string
  salesPriceBase: Prisma.Decimal | number | null
  salePriceBase: Prisma.Decimal | number | null
  barcode: string | null
  /** Ignored here: the MPN is written only by the identifier split, in pushImsProductToWc, behind its flag. */
  mpn?: string | null
}): Record<string, unknown> {
  // IMS holds plain text; WooCommerce reads the name as HTML.
  const updateData: Record<string, unknown> = { name: encodeShopName(product.name) }
  if (product.salesPriceBase) updateData.regular_price = String(Number(product.salesPriceBase))
  updateData.sale_price = product.salePriceBase ? String(Number(product.salePriceBase)) : ''

  // Only send global_unique_id if barcode is purely numeric (WC only accepts numbers)
  if (product.barcode && /^\d+$/.test(product.barcode)) {
    updateData.global_unique_id = product.barcode
  }
  return updateData
}

type PushImsProductToWcResult = {
  success: boolean
  error?: string
  skipped?: boolean
  warning?: string
  /** A retry cannot help: the failure came AFTER WooCommerce accepted the PUT (a verification failure), or is a rejection or a configuration gap that repeats identically (4xx PUT, no SKU, no parent mapping). */
  permanent?: boolean
}

/** The `recordKind` of the open record a failed IMS-to-WooCommerce product push leaves for the retry sweep. */
export const WC_PRODUCT_PUSH_RETRY_KIND = 'product_push_retry'
/** The `recordKind` of an open record for a push that failed AFTER a successful PUT. Visible in the sync log, never retried by the sweep. */
export const WC_PRODUCT_PUSH_PERMANENT_KIND = 'product_push_failed'
/** A failed push is retried for this long after it first failed; after that the FAILED row stays for an operator. */
const WC_PRODUCT_PUSH_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** Per-product backoff: 1h after the first failure, then doubling (2h, 4h, ...), never past the retry window itself. */
const WC_PRODUCT_PUSH_BACKOFF_BASE_MS = 60 * 60 * 1000
/** A PUT answer that can never succeed on a retry: a 4xx rejection (not a timeout 408 or a rate limit 429). 5xx and transport errors stay retryable. */
export function isPermanentWcPutRejection(error: string | undefined): boolean {
  const status = /^WC API PUT error: (\d{3})\b/.exec(error ?? '')
  if (!status) return false
  const code = Number(status[1])
  return code >= 400 && code < 500 && code !== 408 && code !== 429
}

/** The floor for one retry's time box, so a retry that starts at the very end of the budget is still not cut off before it can send. */
const WC_PRODUCT_PUSH_RETRY_MIN_TIMEOUT_MS = 5_000

export function nextProductPushRetryDelayMs(failures: number): number {
  const exponent = Math.min(Math.max(failures, 1) - 1, 20)
  return Math.min(WC_PRODUCT_PUSH_BACKOFF_BASE_MS * 2 ** exponent, WC_PRODUCT_PUSH_RETRY_WINDOW_MS)
}

type PushRetryState = { attempts: number; lastAttemptAt: string; nextDueAt: string }

function readPushRetryState(payload: unknown): Partial<PushRetryState> {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const raw = payload as Record<string, unknown>
  return {
    ...(typeof raw.attempts === 'number' ? { attempts: raw.attempts } : {}),
    ...(typeof raw.lastAttemptAt === 'string' ? { lastAttemptAt: raw.lastAttemptAt } : {}),
    ...(typeof raw.nextDueAt === 'string' ? { nextDueAt: raw.nextDueAt } : {}),
  }
}

/**
 * Push one IMS product to WooCommerce. A failure (an error answer, a timeout, a thrown error) is no longer dropped: it leaves ONE open FAILED
 * ShoppingSyncLog row per product (recorded under a per-product lock, so concurrent failures cannot leave two). A failure BEFORE a successful
 * PUT is picked up by `retryFailedWcProductPushes` with exponential backoff; a failure AFTER the PUT (a verification failure) is recorded as a
 * permanent, visible row and never sent again. A later success closes the row. A push the settings or the hold skipped touches nothing.
 */
export async function pushImsProductToWc(productId: string): Promise<PushImsProductToWcResult> {
  const result = await pushImsProductToWcOnce(productId)
  if (result.skipped) return result
  try {
    if (result.success) {
      await db.shoppingSyncLog.updateMany({
        where: { connector: 'woocommerce', entityType: 'Product', entityId: productId, recordKind: { in: [WC_PRODUCT_PUSH_RETRY_KIND, WC_PRODUCT_PUSH_PERMANENT_KIND] }, status: 'FAILED' },
        data: { status: 'SYNCED', syncedAt: new Date() },
      })
    } else {
      await recordFailedProductPush(productId, result)
    }
  } catch (bookkeepingError) {
    // Recording must never turn a push result into a throw for the caller.
    console.error('[wc-product-push] could not record the push outcome', bookkeepingError)
  }
  return result
}

async function recordFailedProductPush(productId: string, result: PushImsProductToWcResult): Promise<void> {
  const errorMessage = (result.error ?? 'unknown error').slice(0, 2000)
  const recordKind = result.permanent ? WC_PRODUCT_PUSH_PERMANENT_KIND : WC_PRODUCT_PUSH_RETRY_KIND
  await db.$transaction(async (tx) => {
    // Two failures for one product (the save path and the sweep) take turns here, so the second sees the first's row and updates it.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_PRODUCT_PUSH_RECORD_LOCK_NAMESPACE}::int4, hashtext(${productId}))`
    const open = await tx.shoppingSyncLog.findFirst({
      where: { connector: 'woocommerce', entityType: 'Product', entityId: productId, recordKind: { in: [WC_PRODUCT_PUSH_RETRY_KIND, WC_PRODUCT_PUSH_PERMANENT_KIND] }, status: 'FAILED' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, payload: true },
    })
    const now = Date.now()
    const attempts = (readPushRetryState(open?.payload).attempts ?? 0) + 1
    const state: PushRetryState = {
      attempts,
      lastAttemptAt: new Date(now).toISOString(),
      nextDueAt: new Date(now + nextProductPushRetryDelayMs(attempts)).toISOString(),
    }
    if (open) {
      await tx.shoppingSyncLog.update({ where: { id: open.id }, data: { errorMessage, recordKind, payload: state } })
      return
    }
    await tx.shoppingSyncLog.create({
      data: { direction: 'TO_CONNECTOR', status: 'FAILED', entityType: 'Product', entityId: productId, errorMessage, recordKind, payload: state },
    })
  })
}

/**
 * Push again the products whose last push failed before a successful PUT, in the order they come due (backoff per product: 1h, 2h, 4h, ...
 * capped at 7 days). Goes through `retry` (the caller's pushProductMetadata) so the settings gate and the producer hold apply exactly as for
 * the first attempt. Stops starting new pushes at `deadlineAt`; the rest wait for the next pass. Returns counts only.
 */
export async function retryFailedWcProductPushes(
  retry: (productId: string) => Promise<{ success: boolean; skipped?: boolean }>,
  options?: { limit?: number; now?: number; deadlineAt?: number },
): Promise<{ retried: number; resolved: number; remaining: number; deferred: number }> {
  const now = options?.now ?? Date.now()
  const since = new Date(now - WC_PRODUCT_PUSH_RETRY_WINDOW_MS)
  const rows = await db.shoppingSyncLog.findMany({
    where: { connector: 'woocommerce', entityType: 'Product', recordKind: WC_PRODUCT_PUSH_RETRY_KIND, status: 'FAILED', createdAt: { gte: since }, entityId: { not: null } },
    orderBy: { createdAt: 'asc' },
    select: { entityId: true, payload: true, createdAt: true },
    take: 1000,
  })
  const due = new Map<string, number>()
  for (const row of rows) {
    if (row.entityId == null || due.has(row.entityId)) continue
    const state = readPushRetryState(row.payload)
    const dueAt = state.nextDueAt ? Date.parse(state.nextDueAt) : Number.NEGATIVE_INFINITY
    if (!Number.isNaN(dueAt) && dueAt > now) continue
    due.set(row.entityId, Number.isNaN(dueAt) ? Number.NEGATIVE_INFINITY : dueAt)
  }
  const ordered = [...due.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id)
  const ids = ordered.slice(0, options?.limit ?? 50)
  let resolved = 0
  let retried = 0
  for (const id of ids) {
    if (options?.deadlineAt != null && Date.now() >= options.deadlineAt) break
    retried++
    try {
      // Time-box the whole retry (its GET, re-read and PUT) to what is left of the budget: the ambient signal is folded into every
      // WooCommerce request, so one slow store cannot run a single retry minutes past the budget.
      const remaining = options?.deadlineAt != null ? options.deadlineAt - Date.now() : Number.POSITIVE_INFINITY
      const outcome = Number.isFinite(remaining)
        ? await runWithWcAttemptFence(
            { signal: AbortSignal.timeout(Math.max(remaining, WC_PRODUCT_PUSH_RETRY_MIN_TIMEOUT_MS)), stillOwned: async () => true },
            () => retry(id),
          )
        : await retry(id)
      if (outcome.success && !outcome.skipped) resolved++
    } catch (error) {
      console.error('[wc-product-push] retry threw', error)
    }
  }
  return { retried, resolved, remaining: retried - resolved, deferred: ordered.length - retried }
}

async function pushImsProductToWcOnce(
  productId: string,
): Promise<PushImsProductToWcResult> {
  try {
    // The writer re-checks on its own, whatever the caller did: `wc_sync_product_enabled` and
    // `wc_sync_product_direction` decide whether IMS may write to the live product at all. A read
    // that throws is caught below and refuses the push.
    const decision = await readWcProductPushDecision()
    if (!decision.allowed) return { success: true, skipped: true, error: decision.message }
    const { creds, syncVersion } = await snapshotProductSyncContext()
    if (!creds) {
      return { success: false, error: 'WooCommerce not configured. Set wc_url, wc_consumer_key, wc_consumer_secret in Settings.' }
    }
    const product = await db.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        sku: true,
        name: true,
        salesPriceBase: true,
        salePriceBase: true,
        barcode: true,
        mpn: true,
        type: true,
        externalProductId: true,
        parent: { select: { sku: true, externalProductId: true } },
      },
    })
    if (!product?.sku) return { success: false, permanent: true, error: 'Product has no SKU' }

    const updateData = buildImsToWcProductPayload(product)

    let externalProductId: number
    let putPath: string
    // The meta_data of the WooCommerce object about to be written, as just fetched (the identifier split merges into it).
    let currentWcMeta: unknown = undefined
    let currentWcGuid: unknown = undefined
    let currentWcName: string | undefined

    if (product.parent?.sku) {
      const parentWcId = product.parent?.externalProductId != null ? Number(product.parent.externalProductId) : null
      if (!parentWcId || !product.parent?.sku) {
        return { success: false, permanent: true, error: `Variant ${product.sku} is missing a WooCommerce parent mapping` }
      }

      let variationId = product.externalProductId != null ? Number(product.externalProductId) : null
      let fetchedVariationMeta: unknown = undefined
      let fetchedVariationGuid: unknown = undefined
      if (!variationId) {
        const { data, error } = await wcFetch(
          `/products/${parentWcId}/variations`,
          { sku: product.sku, per_page: '100' },
          creds,
        )
        if (error) return { success: false, error }
        const variations = data as WcVariation[]
        const matches = variations.filter((variation) => variation.sku === product.sku)
        if (matches.length !== 1) {
          return { success: false, error: `Expected exactly one WooCommerce variation for SKU ${product.sku} under ${product.parent.sku}` }
        }
        variationId = matches[0].id
        fetchedVariationMeta = matches[0].meta_data
        fetchedVariationGuid = matches[0].global_unique_id
        const persisted = await persistMappingIfVersionMatches(product.id, variationId, syncVersion)
        if (!persisted.ok) {
          return { success: false, error: describeMappingFailure(persisted, product.sku) }
        }
      } else {
        const { data, error } = await wcFetch(`/products/${parentWcId}/variations/${variationId}`, {}, creds)
        if (error) return { success: false, error }
        const variation = data as WcVariation
        if (variation.sku !== product.sku) {
          return { success: false, error: `Cached WooCommerce variation ${variationId} no longer matches SKU ${product.sku}` }
        }
        fetchedVariationMeta = variation.meta_data
        fetchedVariationGuid = variation.global_unique_id
      }

      externalProductId = variationId
      currentWcMeta = fetchedVariationMeta
      currentWcGuid = fetchedVariationGuid
      putPath = `/products/${parentWcId}/variations/${variationId}`
    } else {
      let resolvedId = product.externalProductId != null ? Number(product.externalProductId) : null
      if (resolvedId != null) {
        const { data, error } = await wcFetch(`/products/${resolvedId}`, {}, creds)
        if (error) return { success: false, error }
        const wcProduct = data as WcFullProduct
        if (wcProduct.sku !== product.sku) {
          return { success: false, error: `Cached WooCommerce product ${resolvedId} no longer matches SKU ${product.sku}` }
        }
        currentWcMeta = wcProduct.meta_data
        currentWcGuid = wcProduct.global_unique_id
        currentWcName = wcProduct.name
      } else {
        const { data, error } = await wcFetch('/products', { sku: product.sku, per_page: '2' }, creds)
        if (error) return { success: false, error }

        const wcProducts = (data as WcFullProduct[]).filter((wcProduct) => wcProduct.sku === product.sku)
        if (wcProducts.length !== 1) {
          return {
            success: false,
            error: wcProducts.length === 0
              ? `No WC product found for SKU ${product.sku}`
              : `Ambiguous WC products found for SKU ${product.sku}`,
          }
        }
        resolvedId = wcProducts[0].id
        currentWcMeta = wcProducts[0].meta_data
        currentWcGuid = wcProducts[0].global_unique_id
        currentWcName = wcProducts[0].name
        const persisted = await persistMappingIfVersionMatches(product.id, resolvedId, syncVersion)
        if (!persisted.ok) {
          return { success: false, error: describeMappingFailure(persisted, product.sku) }
        }
      }

      externalProductId = resolvedId
      putPath = `/products/${externalProductId}`
    }

    const versionCheck = await ensureWcSettingsVersionMatches(syncVersion)
    if (!versionCheck.ok) {
      return {
        success: false,
        error: `WooCommerce settings changed while syncing ${product.sku}`,
      }
    }

    // The settings were read at the start, before a run of WooCommerce reads. Saving the Sync page
    // does not bump `wc_settings_version`, so the version check above cannot see it turned off
    // meanwhile: read both settings again immediately before the write. A failed read throws to
    // the catch below and refuses the push.
    const lastLook = await readWcProductPushDecision()
    if (!lastLook.allowed) return { success: true, skipped: true, error: lastLook.message }

    // THE IDENTIFIER SPLIT (o3d-mu0a), behind `product_identifier_split_enabled` (default off). Off: `updateData` is
    // exactly what buildImsToWcProductPayload built, so the PUT body is byte-identical to what IMS always sent. On: the
    // all-digits `global_unique_id` is replaced by one gated on isGtin, and the MPN is written to Yoast's identifier
    // store. Read here, after the settings recheck, so the decision is as fresh as the write.
    let identifierWarning: string | undefined
    let expectedMpn: { key: string; mpn: string } | null = null
    let expectedGuidCleared = false
    if (await readProductIdentifierSplitEnabled()) {
      const isVariation = Boolean(product.parent?.sku)
      const planFrom = (meta: unknown, guid: unknown) => planWcIdentifierWrite({ barcode: product.barcode, mpn: product.mpn, currentMeta: meta, isVariation, currentGlobalUniqueId: guid })
      let plan = planFrom(currentWcMeta, currentWcGuid)
      // The Yoast store is ONE serialised value and WooCommerce REST has no way to update a single sub-key, so the write is
      // a read-modify-write. Narrow the race: re-read immediately before the PUT; if the identifiers moved since the plan's
      // read, re-plan from the fresh read ONCE, and if they moved again skip the push (a later push retries).
      if (plan.payload.meta_data || plan.payload.global_unique_id === '') {
        let settled = false
        for (let attempt = 0; attempt < 2 && !settled; attempt += 1) {
          const { data: fresh, error: freshError } = await wcFetch(putPath, {}, creds)
          if (freshError) return { success: false, error: freshError }
          const freshObject = fresh as { meta_data?: unknown; global_unique_id?: unknown }
          if (wcIdentifierSnapshot(freshObject.meta_data, freshObject.global_unique_id, isVariation) === wcIdentifierSnapshot(currentWcMeta, currentWcGuid, isVariation)) {
            settled = true
          } else {
            currentWcMeta = freshObject.meta_data
            currentWcGuid = freshObject.global_unique_id
            plan = planFrom(currentWcMeta, currentWcGuid)
          }
        }
        if (!settled) {
          return { success: false, error: `WooCommerce identifiers for ${product.sku} changed twice while the push was being prepared; push skipped, it will be retried` }
        }
      }
      delete updateData.global_unique_id
      Object.assign(updateData, plan.payload)
      const written = plan.payload.meta_data?.[0]
      if (written) expectedMpn = { key: written.key, mpn: String(written.value.mpn) }
      if (plan.payload.global_unique_id === '') expectedGuidCleared = true
      identifierWarning = [
        plan.warning,
        plan.leftover ? `Identifier ${plan.leftover} could not be placed (the product holds two codes for one slot) and was not written` : undefined,
      ].filter(Boolean).join('; ') || undefined
    }

    // IMS holds the shop's name cleaned of markup and HTML codes. Where the shop's name, cleaned, already reads as the IMS name, it is not
    // sent: the shop keeps its own writing. The comparison is with the ENCODED name, so the IMS text is decoded back, never cleaned of markup.
    if (currentWcName !== undefined && sameShopName(currentWcName, encodeShopName(product.name))) delete updateData.name

    const { data: putData, error: putError } = await wcPut(putPath, updateData, creds)
    if (putError) return { success: false, ...(isPermanentWcPutRejection(putError) ? { permanent: true } : {}), error: putError }
    if (expectedMpn && wcResponseConfirmsMpn(putData, expectedMpn.key, expectedMpn.mpn) === false) {
      // A plugin filter can reject a meta write and still answer 200: do not call that a success.
      return { success: false, permanent: true, error: `WooCommerce accepted the request but did not store the MPN under ${expectedMpn.key}` }
    }
    if (expectedGuidCleared) {
      const stored = (putData as { global_unique_id?: unknown } | null)?.global_unique_id
      if (typeof stored === 'string' && stored.trim() !== '') {
        return { success: false, permanent: true, error: 'WooCommerce accepted the request but did not clear the stale GTIN field' }
      }
    }

    await db.shoppingSyncLog.create({
      data: {
        direction: 'TO_CONNECTOR',
        status: 'SYNCED',
        entityType: 'Product',
        entityId: productId,
        externalId: String(externalProductId),
        payload: JSON.parse(JSON.stringify(updateData)),
        // An identifier that could not be placed is recorded on the row for a human, never dropped silently. Only the
        // identifier split ever sets it.
        ...(identifierWarning ? { errorMessage: identifierWarning } : {}),
        syncedAt: new Date(),
      },
    })

    return identifierWarning ? { success: true, warning: identifierWarning } : { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Bulk product sync (WC → IMS)
// ---------------------------------------------------------------------------

/**
 * What a bulk product run did, WITH ITS FAILURES SPLIT BY WHETHER A RETRY COULD EVER HELP
 * (o3d-xbt).
 *
 * `errors` is the transient set: a dropped connection, a lock timeout, a WooCommerce 5xx, a
 * settings rebind that overtook the run. The next run can succeed, so the cursor is HELD and the
 * same window is re-read.
 *
 * `permanentErrors` is the set that re-runs to the identical outcome for ever — the same
 * classification `syncWcProductToIms` already returns to the webhook path (o3d-gtk, o3d-fsi,
 * o3d-y89x, o3d-jcx). Holding the cursor for these is not caution, it is a livelock: one product
 * whose GTIN or WooCommerce id belongs to a different IMS row pinned
 * `last_wc_product_sync_at` / `last_wc_product_reconcile_at` at its old value, so EVERY later
 * cycle re-fetched the whole catalogue from that watermark, re-imported all of it, and re-failed
 * on the same product. Unbounded work per cycle, permanently, and no operator-visible signal that
 * it would never clear.
 *
 * Kept as two fields rather than one list with a flag so a caller cannot conflate them by
 * accident: `errors.length === 0` is exactly the question the cursor asks.
 */
export type WcProductBulkSyncResult = SyncResult & { permanentErrors: string[] }

export async function syncAllWcProducts(
  opts: {
    mode?: 'poll' | 'reconcile' | 'manual_reconcile'
    onProgress?: (progress: ProductSyncProgressSnapshot) => Promise<void> | void
    /** Requests one run may make (default MAX_WC_PAGE_WALK_PAGES); lowered by tests to exercise the ceiling. */
    pageCeiling?: number
  } = {},
): Promise<WcProductBulkSyncResult> {
  const result: WcProductBulkSyncResult = { synced: 0, skipped: 0, errors: [], permanentErrors: [] }
  /** The SKUs behind `permanentErrors`, for the one loud line the operator has to act on. */
  const permanentConflictSkus: string[] = []
  const mode = opts.mode ?? 'poll'
  const onProgress = opts.onProgress
  const pageCeiling = opts.pageCeiling ?? MAX_WC_PAGE_WALK_PAGES
  const cursorKey = mode === 'poll' ? 'last_wc_product_sync_at' : 'last_wc_product_reconcile_at'
  // The cursor this run may commit is fixed before its first WooCommerce read (see read-cursor.ts).
  const readStartedAtMs = Date.now()
  // The never-create list this pull starts with, and every SKU the run skips (which may have been added to the list mid-pull): if any of them
  // leaves the list before the cursor commit below, the cursor is not written (see wcProductPullExclusionsStillHold).
  const startExclusions = await loadWcProductPullExclusions()
  const skippedSkus = new Set<string>()
  let totalProducts = 0
  let processedProducts = 0

  const [lastSyncSetting, existingProduct] = await Promise.all([
    db.setting.findUnique({ where: { key: cursorKey } }),
    db.product.findFirst({ select: { id: true } }),
  ])

  // After a product reset or on a fresh install, there is nothing local to
  // reconcile against. Ignore any stale cursor and force a full import.
  const modifiedAfter = existingProduct ? (lastSyncSetting?.value ?? null) : null

  let page = 1
  let totalPages = 1
  /**
   * o3d-xnwu: the walk ends on an EMPTY PAGE, not on `totalPages`. Until this is true the run is an
   * incomplete read and the cursor below must not move — see describeWcPageWalkCeilingStall.
   */
  let endedOnEmptyPage = false

  async function reportProgress(message: string, currentPage = page) {
    if (!onProgress) return
    await onProgress({
      message,
      processed: processedProducts,
      synced: result.synced,
      skipped: result.skipped,
      totalProducts,
      currentPage,
      totalPages,
      errors: [...result.errors],
      permanentErrors: [...result.permanentErrors],
    })
  }

  await reportProgress('Preparing WooCommerce product import...', 0)

  // THE WAY BACK for a buried product. The walk below reads by `modified_after`, so a product buried
  // by an earlier run is only found again if WooCommerce touches it; an IMS-side fix does not. Re-attempt a
  // bounded number of the ids recorded as buried, fetched directly, IN ADDITION to the window. Skipped on a
  // full import (no cursor): that walk covers every product anyway.
  const conflictDelta: PermanentConflictDelta = { add: [], remove: [], attempted: [], failed: [] }
  const stuckRetries: string[] = []
  const noteRetryFailure = (entry: { id: number; sku: string; attempts?: number }, error: string) => {
    // A failing re-attempt is recorded on its own id and NEVER held against the product cursor: the window walk is
    // what the cursor describes, and one stuck id must not stop every later change being picked up.
    conflictDelta.failed.push({ id: entry.id, error })
    if ((entry.attempts ?? 0) + 1 >= PERMANENT_CONFLICT_ATTEMPT_WARNING_THRESHOLD) stuckRetries.push(`${entry.sku || `id ${entry.id}`} (${(entry.attempts ?? 0) + 1} attempts: ${error.slice(0, 100)})`)
  }
  const recoveredSkus: string[] = []
  const archivedSkus: string[] = []
  const storedConflicts = await readPermanentConflicts()
  const storedConflictIds = new Set(storedConflicts.map((item) => item.id))
  if (modifiedAfter && storedConflicts.length > 0) {
    const { chosen, notAttempted } = selectPermanentConflictReattempts(storedConflicts)
    for (const entry of chosen) {
      const { creds: retryCreds, syncVersion: retryVersion } = await snapshotProductSyncContext()
      // A conflict recorded after this read (a webhook for the product just published) is not the one dropped below.
      const readAt = new Date()
      const { data: fetched, error: fetchError } = await wcFetch(`/products/${entry.id}`, {}, retryCreds)
      if (fetchError) {
        if (/^WC API error: 404\b/.test(fetchError)) {
          // Gone from WooCommerce: nothing left to import, so nothing left to keep re-attempting.
          conflictDelta.remove.push({ id: entry.id, at: new Date().toISOString() })
        } else {
          noteRetryFailure(entry, fetchError)
        }
        continue
      }
      const fetchedProduct = fetched as WcFullProduct | null
      if (!fetchedProduct || !fetchedProduct.sku) {
        // A product with no SKU is skipped by the main loop too: it cannot be imported, so stop carrying it.
        conflictDelta.remove.push({ id: entry.id, at: new Date().toISOString() })
        continue
      }
      // Archived in IMS and not on sale in the shop: there is nothing to import, and nothing for an operator to resolve.
      // Publishing it moves its modified date, so the walk below picks it up again and reports any conflict it still has.
      try {
        if (await dropArchivedConflict(fetchedProduct, entry.id, readAt, retryVersion)) {
          archivedSkus.push(fetchedProduct.sku)
          continue
        }
      } catch (error) {
        noteRetryFailure(entry, error instanceof Error ? error.message : String(error))
        continue
      }
      const retried = await syncWcProductToIms(fetchedProduct, retryVersion, skippedSkus)
      if (retried.success) {
        result.synced++
        conflictDelta.remove.push({ id: entry.id, at: new Date().toISOString() })
        recoveredSkus.push(fetchedProduct.sku)
      } else if (retried.permanent) {
        // Still buried: already reported when it was first buried, so not re-announced every run.
        conflictDelta.attempted.push(entry.id)
      } else {
        noteRetryFailure(entry, retried.error ?? 'import failed')
      }
    }
    if (notAttempted.length > 0) {
      // A bound that stays quiet reads as "covered everything".
      await logActivity({
        entityType: 'SYNC', action: 'wc_product_conflict_reattempt_deferred', tag: 'sync', level: 'WARNING',
        description: `${notAttempted.length} of ${storedConflicts.length} buried WooCommerce product(s) were NOT re-attempted this run `
          + `(at most ${MAX_PERMANENT_CONFLICT_REATTEMPTS} per run; least recently attempted go first, so later runs reach them). `
          + `Not re-attempted: ${notAttempted.slice(0, 20).map((item) => item.sku || `id ${item.id}`).join(', ')}${notAttempted.length > 20 ? `, and ${notAttempted.length - 20} more` : ''}.`,
        metadata: { mode, notAttemptedIds: notAttempted.slice(0, 50).map((item) => item.id), stored: storedConflicts.length },
        resolveUser: false,
      })
    }
  }

  // KEYSET WALK ON MODIFICATION TIME, not offsets (see modified-keyset-walk.ts). Offset paging over `orderby=modified` skipped a product
  // whenever an already-read product was edited mid-walk (it moves to the end and every later offset drops by one), and WP_Query gives
  // `post_modified` no tiebreak, so rows sharing a second could be dropped between pages. Every request is page 1 of
  // `modified_after = <position>`, oldest first; ties at a boundary are read exhaustively by window.
  // THE CEILING, NOT THE HEADER. `totalPages` is progress text from here on: a store that sends an
  // empty or absent `x-wp-totalpages` used to end this walk after page one with NO error, and the
  // cursor below advanced past every product it never asked for (o3d-xnwu). The walk ends on an EMPTY PAGE.
  let latestPageVersion: Awaited<ReturnType<typeof snapshotProductSyncContext>>['syncVersion'] | undefined
  /** When the current page was asked for: a conflict recorded after this is not one an archived skip may drop. */
  let latestPageReadAt = new Date()
  const startPositionMs = modifiedAfter ? Date.parse(modifiedAfter) : NaN
  const fetchProductsPage = async (params: Record<string, string>) => {
    // Snapshot BEFORE the page fetch, so the version travels with the payload it describes
    // (o3d-mlc7). Fetching first and snapshotting per-product cannot see a rebind that
    // landed between the two.
    const { creds: pageCreds, syncVersion: pageVersion } = await snapshotProductSyncContext()
    latestPageVersion = pageVersion
    latestPageReadAt = new Date()
    const { data, totalPages: tp, totalItems, error } = await wcFetch('/products', params, pageCreds)
    if (error) return { rows: null, error }
    totalPages = tp
    // Only the FIRST request covers the whole set: every later keyset, window or probe request counts only what is left of it.
    if (page === 1 && totalItems > 0) totalProducts = totalItems
    const rows = data as WcFullProduct[]
    if (rows.length > 0 && totalProducts === 0) totalProducts = rows.length
    if (rows.length > 0) await reportProgress('Importing WooCommerce products...')
    return { rows, error: null, total: totalItems }
  }
  /** The product's GMT modified time, or null when absent or not a real date (WooCommerce serves `0000-00-00` as nothing or as a year before 1). Such a product is imported but never places the position. */
  const wcProductModifiedMs = (product: WcFullProduct): number | null => {
    const raw = product.date_modified_gmt
    if (typeof raw !== 'string' || raw === '') return null
    const ms = parseWcGmtInstant(raw).getTime()
    return Number.isNaN(ms) || ms < Date.parse('2000-01-01T00:00:00Z') ? null : ms
  }
  /** Parents and variations the pull declined to create because their SKU is on `wc_product_pull_excluded_skus`. */
  let excludedSkipped = 0
  /** Products the pull declined to create because they are translations (another language than the source). */
  let otherLanguageSkipped = 0
  /** Products the walk did not import because they are Archived in IMS and not published in the shop. */
  const archivedWalkSkus: string[] = []
  const importProduct = async (product: WcFullProduct) => {
    if (!product.sku) {
      processedProducts++
      result.skipped++
      await reportProgress(
        totalProducts > 0
          ? `Importing WooCommerce products... ${Math.min(totalProducts, processedProducts)} / ${totalProducts} processed`
          : 'Importing WooCommerce products...',
      )
      return
    }
    // Rows are handled right after the page they came with, so this is the version that page was fetched at (o3d-mlc7).
    const pageVersion = latestPageVersion
    // The same decision as for a re-attempted conflict: without it, any draft edit in the shop records the conflict again.
    let archived = false
    try {
      archived = pageVersion !== undefined && await dropArchivedConflict(product, product.id, latestPageReadAt, pageVersion)
    } catch (error) {
      processedProducts++
      result.errors.push(`SKU ${product.sku}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (archived) {
      processedProducts++
      result.skipped++
      archivedWalkSkus.push(product.sku)
      return
    }
    const r = await syncWcProductToIms(product, pageVersion, skippedSkus)
    processedProducts++
    if (r.success && r.excluded) {
      // On the operator's never-create list and not in IMS: counted as skipped, never an error, so it cannot hold the cursor.
      result.skipped++
      excludedSkipped++
    } else if (r.success && r.otherLanguage) {
      result.skipped++
      otherLanguageSkipped++
    } else if (r.success) {
      excludedSkipped += r.excludedVariations ?? 0
      result.synced++
      if (storedConflictIds.has(product.id)) conflictDelta.remove.push({ id: product.id, at: new Date().toISOString() })
    } else if (r.permanent) {
      // The SAME classification the webhook path acts on (o3d-gtk). Re-importing this payload
      // reaches the identical conflict, so it must not hold the cursor — but it is not swallowed
      // either: it is counted, named in the loud line below, and already has a
      // `PERMANENT_CONFLICT:`-prefixed FAILED row in the sync log written by syncWcProductToIms.
      result.permanentErrors.push(`SKU ${product.sku}: ${r.error}`)
      permanentConflictSkus.push(product.sku)
      conflictDelta.add.push({ id: product.id, sku: product.sku })
    } else {
      result.errors.push(`SKU ${product.sku}: ${r.error}`)
    }

    await reportProgress(
      totalProducts > 0
        ? `Importing WooCommerce products... ${Math.min(totalProducts, processedProducts)} / ${totalProducts} processed`
        : 'Importing WooCommerce products...',
    )
  }
  const walked = await walkWcModifiedKeyset<WcFullProduct>({
    baseParams: { status: 'any' },
    startPosition: Number.isFinite(startPositionMs) ? startPositionMs : null,
    maxPages: pageCeiling,
    onRequest: async (request) => {
      page = request
      await reportProgress(`Fetching WooCommerce products... page ${page}${totalPages > 1 ? ` / ${totalPages}` : ''}`)
    },
    fetchPage: fetchProductsPage,
    getId: (product) => product.id,
    getModified: wcProductModifiedMs,
    handle: importProduct,
  })
  endedOnEmptyPage = walked.endedOnEmptyPage
  page = walked.pages + 1
  if (walked.error) {
    result.errors.push(walked.error)
    await reportProgress(`Failed to fetch WooCommerce products: ${walked.error}`)
  }
  if (excludedSkipped > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_pull_excluded_skipped', tag: 'sync', level: 'INFO',
      description: `WooCommerce product pull: ${excludedSkipped} product(s) or variation(s) not created because their SKU is on the excluded list`,
      metadata: { mode, count: excludedSkipped },
      resolveUser: false,
    })
  }
  if (otherLanguageSkipped > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_pull_other_language_skipped', tag: 'sync', level: 'INFO',
      description: `WooCommerce product pull: ${otherLanguageSkipped} product(s) not created because they are not in the shop's source language`,
      metadata: { mode, count: otherLanguageSkipped },
      resolveUser: false,
    })
  }
  // Products with no real modified time are imported but cannot place the position: say so once, naming them.
  if (walked.unplaceable.length > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_sync_unplaceable_modified', tag: 'sync', level: 'WARNING',
      description: `${walked.unplaceable.length} WooCommerce product(s) have no readable modified date (id ${walked.unplaceable.slice(0, 20).join(', ')}${walked.unplaceable.length > 20 ? ', ...' : ''}). `
        + 'They were imported, but they cannot move the sync position, so they are re-read by a full walk. Re-saving them in WooCommerce stamps a modified date.',
      metadata: { mode, cursorKey, ids: walked.unplaceable.slice(0, 50) },
      resolveUser: false,
    })
  }
  if (walked.windowShortfalls > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_sync_window_count_mismatch', tag: 'sync', level: 'WARNING',
      description: `${walked.windowShortfalls} WooCommerce product window(s) held fewer distinct products than the store counted (products edited during the read explain this). Nothing was held back; the window was read in id order.`,
      metadata: { mode, cursorKey },
      resolveUser: false,
    })
  }
  // MONOTONICITY GUARD. A store (or a plugin) that ignores `orderby=modified` serves rows in some other order, and a keyset position derived
  // from that order runs ahead of unread rows. The ERROR is raised so it is visible, and THIS RUN FALLS BACK to the previous full walk (offset
  // pages in the store's own creation-date order, from the stored cursor, no partial advance): the same behaviour as before the keyset walk, so
  // product sync keeps working. The cursor advances only if that walk ends on an empty page.
  let fallbackWalk = false
  if ((!walked.ordered || walked.unplaceablePage) && !walked.error) {
    fallbackWalk = true
    const message = walked.unplaceablePage && walked.ordered
      ? 'A whole page of WooCommerce products carried no readable modified date, so the sync position cannot be placed from it. This run fell back to the plain full walk with no partial advance. '
        + 'The remedy is in the WooCommerce help page, under the products-with-no-modified-date section.'
      : 'The WooCommerce product walk received rows that were not in ascending modified order, so the store is not honouring `orderby=modified` '
      + '(a plugin that overrides the product sort order, or a site timezone / import that left the local and GMT modified dates more than an hour apart). '
      + `This run fell back to the plain full walk from the cursor "${cursorKey}" with no partial advance. The remedy is in the WooCommerce help page, under the unordered-store section.`
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_sync_unordered_read', tag: 'sync', level: 'ERROR',
      description: message,
      metadata: { mode, cursorKey, modifiedAfter, pagesRead: walked.pages },
      resolveUser: false,
    })
    endedOnEmptyPage = false
    let fallbackPage = 1
    while (fallbackPage <= pageCeiling) {
      page = fallbackPage
      // orderby=id explicitly: a plugin that only fills in a missing orderby cannot change this read, and new products append at the end.
      const params: Record<string, string> = { per_page: '100', page: String(fallbackPage), status: 'any', orderby: 'id', order: 'asc' }
      if (modifiedAfter) params.modified_after = modifiedAfter
      const fetched = await fetchProductsPage(params)
      if (fetched.error) { result.errors.push(fetched.error); break }
      if ((fetched.rows ?? []).length === 0) { endedOnEmptyPage = true; break }
      for (const product of fetched.rows ?? []) await importProduct(product)
      fallbackPage++
    }
  }

  // ONE LOUD LINE, and it is emitted BEFORE the cursor moves past these products (o3d-xbt) — in
  // the SAME TRANSACTION as the advance (o3d-xbt r2, Codex MEDIUM).
  //
  // Advancing the cursor is the right call — see WcProductBulkSyncResult — but it means the next
  // run will not even look at these SKUs, so this is the only place the operator is told. ERROR,
  // not WARNING: nothing will import these products until someone resolves the duplicate GTIN /
  // WooCommerce id / structure conflict, and the run itself has stopped complaining about them.
  //
  // "Before" was being carried by `await logActivity(...)` standing above the upsert, and that is
  // not a guarantee: `logActivity` catches its own persistence failure, logs to stderr and returns
  // void, so a failed INSERT reaches the next statement looking exactly like a successful one. The
  // cursor would then advance past products whose only record names nobody — the rule this line
  // exists to satisfy ("the loud line is emitted before the cursor moves, BECAUSE advancing means
  // nothing looks at them again") inverted into its own failure mode, silently. A rule that has to
  // hold needs a logger whose failure is visible, which is `logActivityInTransaction`: it does not
  // catch, so the record and the advance commit together or neither does. Same shape as the
  // operator assertion in app/actions/accounting-settlement.ts.
  const permanentConflictLine = {
    entityType: 'SYNC' as const,
    action: 'wc_product_sync_permanent_conflicts',
    tag: 'sync' as const,
    level: 'ERROR' as const,
    description: `WC product ${mode === 'poll' ? 'poll' : 'reconciliation'} could not import `
      + `${result.permanentErrors.length} product(s) and never will without an operator: `
      + `${permanentConflictSkus.join(', ')}. The sync cursor was advanced past them so the rest of `
      + 'the catalogue keeps syncing. Resolve the duplicate SKU / barcode / WooCommerce id, or the '
      + 'product-structure conflict on /sync/exceptions. Each later run re-fetches these products by id '
      + '(a bounded number per run) and imports them once the conflict is gone, with no '
      + 'change needed on the WooCommerce side.',
    metadata: { mode, skus: permanentConflictSkus, permanentErrors: result.permanentErrors },
  }

  // Advance the cursor when nothing TRANSIENT failed. Advancing after a fetch or import error that
  // a retry could fix would permanently skip remote changes older than now — but refusing to
  // advance for a failure no retry can fix pins the cursor for ever, which is o3d-xbt: the whole
  // catalogue re-read and re-imported every cycle, for one product that can never succeed.
  //
  // THE RESIDUAL, STATED RATHER THAN GLOSSED. Advancing means the next run does not look at these
  // SKUs at all, and half of the remedies are IMS-side (clear the IMS product's external mapping,
  // resolve the structure conflict on /sync/exceptions) — those do not move WooCommerce's
  // `date_modified`, so the fixed product is not re-imported until WooCommerce next touches it.
  // The bounded re-attempt list at the top of the run is the way back; the ERROR line above says so.
  // The webhook path has the same property. It is not a reason to keep the cursor pinned, because a
  // pinned cursor re-reads the WHOLE catalogue every cycle for ever and still never imports the conflicted product.
  // A WALK THAT NEVER ENDED IS AN ERROR, AND IT LANDS IN `errors` SO THE CURSOR IS HELD (o3d-xnwu).
  // Not in `permanentErrors`: nothing about the catalogue is established by a truncated read, so
  // nothing may be buried. `break` on a fetch error above already pushed its own error, so this
  // only fires on a clean walk that RAN OUT OF CEILING.
  //
  // AND THAT IS A STALL, NOT A TRUNCATION TO RETRY (round 3, Codex MEDIUM). Round 2 wrote here that
  // "a retry against a store that starts sending the header again succeeds". That reasoning covers
  // the OTHER cause of an unended walk. This one is the catalogue in the window being wider than
  // 1000 pages: the header is fine, the store is fine, and because this error holds `cursorKey` the
  // next run rebuilds the identical `modified_after` window, re-reads the identical 100,000
  // products and stops in the identical place — for ever, never reaching what is past it. So it
  // says so, and it escalates, rather than logging one line that reads as "wait and it will clear".
  //
  // RECOVERY (this walk is keyset-paged, oldest-modified first): when the ceiling is hit with progress, the proven position (everything at or before
  // it was read, rows observed ascending) is a sound place to resume from. The cursor is carried there (only if later than the stored one) and the run
  // reports a WARNING that the backlog is not finished; the next run continues from it. With no proven position (the position never moved: more
  // products within the safety margin of one modified time than the ceiling covers, or the order was not trusted) the ERROR stands.
  const ranOutOfCeiling = !endedOnEmptyPage && result.errors.length === 0
  let partialCursor: string | null = null
  if (ranOutOfCeiling) {
    partialCursor = fallbackWalk ? null : wcPartialAdvanceCursor(walked.position, lastSyncSetting?.value, Date.parse(wcPullCursorCandidate(readStartedAtMs)))
    if (partialCursor) {
      const message = describeWcPageWalkCeilingPartialAdvance('product', cursorKey, partialCursor)
      result.warnings = [...(result.warnings ?? []), message]
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_sync_ceiling_partial_advance',
        tag: 'sync',
        level: 'WARNING',
        description: message,
        metadata: { mode, cursorKey, modifiedAfter, advancedTo: partialCursor, pagesRead: page - 1, ceiling: pageCeiling },
        resolveUser: false,
      })
    } else {
      result.errors.push(describeWcPageWalkCeilingStall('product', cursorKey))
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_sync_ceiling_stall',
        tag: 'sync',
        level: 'ERROR',
        description: result.errors[result.errors.length - 1],
        metadata: { mode, cursorKey, modifiedAfter, pagesRead: page - 1, ceiling: pageCeiling },
        resolveUser: false,
      })
    }
  }

  // Record the burials and the recoveries BEFORE the cursor moves past them, so a burial that is
  // not on the list never has its cursor advanced (a failed write throws and the cursor stays).
  const { rejected: unlistedConflicts } = await recordPermanentConflictDelta(conflictDelta)
  if (unlistedConflicts.length > 0) {
    // The list is FULL (a bound that is not expected to be reached). It never evicts, and it never holds the cursor
    // either: holding it would re-read a growing window for ever. The overflowing products are recorded durably in
    // `wc_product_conflict_overflow` (written with the list, under its lock) and named in this ERROR.
    const unlistedNames = unlistedConflicts.slice(0, 20).map((item) => item.sku || `id ${item.id}`).join(', ')
    const message = `The list of buried WooCommerce products is full (${MAX_STORED_PERMANENT_CONFLICTS}), so ${unlistedConflicts.length} new product(s) with a conflict cannot be re-attempted automatically `
      + `(${unlistedNames}). The product sync carries on. These products stay listed until their conflicts are fixed. They are kept in the setting wc_product_conflict_overflow.`
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_conflict_list_full', tag: 'sync', level: 'ERROR',
      description: message,
      metadata: { mode, unlistedIds: unlistedConflicts.slice(0, 50).map((item) => item.id) },
      resolveUser: false,
    })
  }
  if (stuckRetries.length > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_conflict_reattempt_stuck', tag: 'sync', level: 'WARNING',
      description: `${stuckRetries.length} buried WooCommerce product(s) have failed their automatic re-attempt ${PERMANENT_CONFLICT_ATTEMPT_WARNING_THRESHOLD} or more times in a row for a reason that may clear by itself (a store or database error), so they are still not imported: ${stuckRetries.slice(0, 10).join('; ')}. The product sync itself is not held back by them.`,
      metadata: { mode, count: stuckRetries.length },
      resolveUser: false,
    })
  }
  if (recoveredSkus.length > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_conflict_recovered', tag: 'sync', level: 'INFO',
      description: `Imported ${recoveredSkus.length} previously buried WooCommerce product(s) on re-attempt: ${recoveredSkus.slice(0, 20).join(', ')}.`,
      resolveUser: false,
    })
  }

  if (archivedSkus.length > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_conflict_dropped_archived', tag: 'sync', level: 'INFO',
      description: `${archivedSkus.length} WooCommerce product(s) with a stored conflict are Archived in IMS and not published in the shop, so they were not imported and the conflict was removed: ${archivedSkus.slice(0, 20).join(', ')}.`,
      metadata: { mode, skus: archivedSkus },
      resolveUser: false,
    })
  }

  if (archivedWalkSkus.length > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'wc_product_pull_archived_skipped', tag: 'sync', level: 'INFO',
      description: `WooCommerce product pull: ${archivedWalkSkus.length} product(s) not imported because they are Archived in IMS and not published in the shop: ${archivedWalkSkus.slice(0, 20).join(', ')}.`,
      metadata: { mode, skus: archivedWalkSkus.slice(0, 200) },
      resolveUser: false,
    })
  }

  if (result.errors.length === 0) {
    const cursorAt = partialCursor ?? wcPullCursorCandidate(readStartedAtMs)
    await db.$transaction(async (tx) => {
      // Inside, and FIRST, so a failure to record the burial aborts the burial. `userId` is passed
      // explicitly because the session lookup logActivity falls back on is a cache() read with no
      // place in a transaction; this is a background run and there is no user to name.
      if (result.permanentErrors.length > 0) {
        await logActivityInTransaction(tx, { ...permanentConflictLine, userId: null })
      }
      // A SKU taken off the never-create list while this pull ran was skipped by it, so the pull's position must not stand: leave the cursors
      // as the save left them (absent) and the next pull is a full walk.
      if (!(await wcProductPullExclusionsStillHold(tx as unknown as Parameters<typeof wcProductPullExclusionsStillHold>[0], new Set([...startExclusions, ...skippedSkus])))) return
      // Never behind what is stored (only sweeps write it; the product webhook keeps its own stamp).
      await advancePullCursor(tx, cursorKey, cursorAt)
      // A clean reconcile reads every product the poll would (status=any), so the poll cursor follows it:
      // webhooks no longer move that cursor, and in webhook-primary mode no poll runs to do it.
      // A partial advance is not a finished reconcile, so the poll cursor does not follow it.
      if (mode !== 'poll' && !partialCursor) await advancePullCursor(tx, 'last_wc_product_sync_at', cursorAt)
    })
  } else if (result.permanentErrors.length > 0) {
    // The cursor is HELD by a transient failure, so these SKUs are re-read and re-reported by the
    // next run: nothing is being buried, and best-effort is the right cost for a line that will be
    // emitted again. It is still emitted now, because a run can be transiently failing for weeks.
    await logActivity({ ...permanentConflictLine, resolveUser: false })
  }

  if (result.synced > 0) {
    await logActivity({
      entityType: 'SYNC', action: 'product_sync', tag: 'sync', level: 'INFO',
      description: `WC product ${mode === 'poll' ? 'poll' : 'reconciliation'}: ${result.synced} synced, ${result.skipped} skipped`,
      resolveUser: false,
    })
  }

  return result
}
export async function isWcProductWebhookPrimaryActive(): Promise<boolean> {
  const [secret, lastReceived] = await Promise.all([
    getSettingValue('wc_webhook_secret'),
    db.setting.findUnique({ where: { key: 'wc_product_webhook_last_received_at' } }),
  ])

  if (!secret || !lastReceived?.value) return false
  const ts = Date.parse(lastReceived.value)
  if (!Number.isFinite(ts)) return false
  return (Date.now() - ts) <= WEBHOOK_PRIMARY_FRESH_MS
}
