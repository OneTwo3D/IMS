#!/usr/bin/env tsx
//
// Correction for data saved before the rule in lib/products/effective-status.ts: lists every variation whose shown status
// is not the one the rule gives from its stored own status and its parent's, and with --apply re-derives them. It cannot
// tell that a stored own status is itself wrong.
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
import { queueShopStatusSync } from '../lib/products/shop-status'
import { queueWmsDiscontinueSync } from '../lib/domain/wms/product-discontinue'
import { runStatusChangeSideEffects } from '../lib/products/status-change-effects'

const APPLY = process.argv.includes('--apply')

type Row = {
  parentId: string
  parentSku: string
  parentStatus: ProductLifecycleStatus
  sku: string
  shownStatus: ProductLifecycleStatus
  ownStatus: ProductLifecycleStatus
  stock: string
}

async function main() {
  console.log(`[rederive-variation-statuses] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  // to_jsonb: reads the own status as null where the column does not exist yet.
  const variations = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT p."id" AS "parentId", p."sku" AS "parentSku", p."lifecycleStatus"::text AS "parentStatus", c."sku" AS "sku",
           c."lifecycleStatus"::text AS "shownStatus",
           COALESCE(to_jsonb(c)->>'ownLifecycleStatus', c."lifecycleStatus"::text) AS "ownStatus",
           COALESCE((SELECT SUM(s."quantity") FROM "stock_levels" s WHERE s."productId" = c."id"), 0)::text AS "stock"
    FROM "products" c
    JOIN "products" p ON p."id" = c."parentId"
    ORDER BY p."sku", c."sku"
  `)
  // The rule itself decides, not a copy of it in SQL.
  const rows = variations.filter((row) => row.shownStatus !== effectiveStatus(row.ownStatus, row.parentStatus))

  console.log('parent SKU\tparent status\tvariation SKU\town status\tstock')
  for (const row of rows) console.log([row.parentSku, row.parentStatus, row.sku, row.ownStatus, row.stock].join('\t'))
  console.log(`${rows.length} variation(s), ${rows.filter((row) => Number(row.stock) !== 0).length} with stock`)

  if (!APPLY) {
    console.log('DRY RUN: nothing written. Re-run with --apply to re-derive.')
    return
  }
  let changed = 0
  for (const parentId of new Set(rows.map((row) => row.parentId))) {
    // The shop and warehouse jobs are only queued here; the outbox crons send them.
    const changes = await db.$transaction(async (tx) => {
      const changed = await rederiveChildren(tx, parentId)
      const ids = changed.map((change) => change.id)
      await queueShopStatusSync(tx, ids)
      await queueWmsDiscontinueSync(tx, ids, { warehouse: true })
      return changed
    }, { maxWait: 15_000, timeout: 75_000 })
    await runStatusChangeSideEffects(changes, { warehouse: true })
    changed += changes.length
  }
  console.log(`APPLIED: ${changed} variation(s) re-derived.`)
}

main()
  .then(() => process.exit(0))
  .catch((error) => { console.error('FAILED:', error); process.exit(1) })
