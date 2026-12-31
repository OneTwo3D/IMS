#!/usr/bin/env tsx
//
// Correction for data saved before the rule in lib/products/effective-status.ts: lists every variation whose shown status
// is not the one the rule gives from its stored own status and its parent's, and with --apply re-derives them. It cannot
// tell that a stored own status is itself wrong.
//
// It also lists, separately, every variation that shows the right status but still owes the shop a switch-off
// (lib/products/shop-status.ts): own Archived or Component under a parent that is not Active, not switched off by IMS, and
// not queued by an earlier run of this script. --apply queues those too.
//
//   tsx scripts/rederive-variation-statuses.ts            # dry run: writes nothing
//   tsx scripts/rederive-variation-statuses.ts --apply    # write, then queue the shop status, stock and warehouse syncs
//
// The dry run also works on a database that does not have the own-status column yet. --apply pushes stock to the shop
// through the configured connector. Not run by a deploy.

import { Prisma, type ProductLifecycleStatus } from '../app/generated/prisma/client'
import { db } from '../lib/db/index'
import { effectiveStatus } from '../lib/products/effective-status'
import { rederiveChildren } from '../lib/products/status-inheritance'
import { queueShopStatusSync, wantedShopStatus } from '../lib/products/shop-status'
import { queueWmsDiscontinueSync } from '../lib/domain/wms/product-discontinue'
import { runStatusChangeSideEffects } from '../lib/products/status-change-effects'
import { logActivityInTransaction } from '../lib/activity-log'

const APPLY = process.argv.includes('--apply')
/** Written with each shop switch-off queued here, so that a later run does not queue it again. */
const SHOP_QUEUED_ACTION = 'variation_shop_hide_queued'

type Row = {
  parentId: string
  parentSku: string
  parentStatus: ProductLifecycleStatus
  id: string
  sku: string
  shownStatus: ProductLifecycleStatus
  ownStatus: ProductLifecycleStatus
  stock: string
  hiddenByIms: boolean
  shopQueuedBefore: boolean
}

async function main() {
  console.log(`[rederive-variation-statuses] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  // to_jsonb: reads the own status as null where the column does not exist yet.
  const variations = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT p."id" AS "parentId", p."sku" AS "parentSku", p."lifecycleStatus"::text AS "parentStatus", c."id" AS "id", c."sku" AS "sku",
           c."lifecycleStatus"::text AS "shownStatus",
           COALESCE(to_jsonb(c)->>'ownLifecycleStatus', c."lifecycleStatus"::text) AS "ownStatus",
           COALESCE((SELECT SUM(s."quantity") FROM "stock_levels" s WHERE s."productId" = c."id"), 0)::text AS "stock",
           to_jsonb(c)->>'shopHiddenByImsAt' IS NOT NULL AS "hiddenByIms",
           EXISTS (SELECT 1 FROM "activity_logs" a
                   WHERE a."action" = ${SHOP_QUEUED_ACTION} AND a."entityType" = 'PRODUCT' AND a."entityId" = c."id") AS "shopQueuedBefore"
    FROM "products" c
    JOIN "products" p ON p."id" = c."parentId"
    ORDER BY p."sku", c."sku"
  `)
  // The rule itself decides, not a copy of it in SQL.
  const rows = variations.filter((row) => row.shownStatus !== effectiveStatus(row.ownStatus, row.parentStatus))

  // The shown status is right, but nothing has switched the variation off in the shop. Under an Active parent the writers
  // of a status have always queued that themselves.
  const shopOnly = variations.filter((row) => row.shownStatus === effectiveStatus(row.ownStatus, row.parentStatus)
    && row.parentStatus !== 'ACTIVE' && !row.hiddenByIms && !row.shopQueuedBefore
    && wantedShopStatus({ isVariation: true, own: row.ownStatus, shown: row.shownStatus, parentShown: row.parentStatus, hiddenByIms: false }) === 'hide')

  console.log('parent SKU\tparent status\tvariation SKU\town status\tstock')
  for (const row of rows) console.log([row.parentSku, row.parentStatus, row.sku, row.ownStatus, row.stock].join('\t'))
  console.log(`${rows.length} variation(s), ${rows.filter((row) => Number(row.stock) !== 0).length} with stock`)
  if (shopOnly.length > 0) {
    console.log('parent SKU\tparent status\tvariation SKU\tshop only')
    for (const row of shopOnly) console.log([row.parentSku, row.parentStatus, row.sku, `status stays ${row.shownStatus}, shop would be hidden`].join('\t'))
  }
  console.log(`${shopOnly.length} variation(s) with only the shop to switch off`)

  if (!APPLY) {
    console.log('DRY RUN: nothing written. Re-run with --apply to re-derive.')
    return
  }
  let changed = 0
  let queued = 0
  for (const parentId of new Set([...rows, ...shopOnly].map((row) => row.parentId))) {
    // The shop and warehouse jobs are only queued here; the outbox crons send them.
    const changes = await db.$transaction(async (tx) => {
      const changed = await rederiveChildren(tx, parentId)
      const ids = changed.map((change) => change.id)
      // Returns only what was really queued: nothing without a shop address or while the shop write is held, and such a
      // variation is then listed again by the next run.
      const shopQueued = await queueShopStatusSync(tx, [...ids, ...shopOnly.filter((row) => row.parentId === parentId).map((row) => row.id)])
      for (const row of variations.filter((entry) => shopQueued.includes(entry.id) && entry.parentStatus !== 'ACTIVE')) {
        await logActivityInTransaction(tx, {
          entityType: 'PRODUCT', entityId: row.id, action: SHOP_QUEUED_ACTION, tag: 'sync', userId: null,
          description: `${row.sku}: switching it off in the shop was queued by the variation status correction script`,
        })
      }
      queued += shopQueued.length
      await queueWmsDiscontinueSync(tx, ids, { warehouse: true })
      return changed
    }, { maxWait: 15_000, timeout: 75_000 })
    await runStatusChangeSideEffects(changes, { warehouse: true })
    changed += changes.length
  }
  console.log(`APPLIED: ${changed} variation(s) re-derived, ${queued} shop status job(s) queued.`)
}

main()
  .then(() => process.exit(0))
  .catch((error) => { console.error('FAILED:', error); process.exit(1) })
