#!/usr/bin/env tsx
//
// One-off correction for data saved before variations followed their parent's lifecycle status: lists every variation
// whose shown status is not the one the rule gives, and with --apply re-derives them.
//
//   tsx scripts/rederive-variation-statuses.ts            # dry run: writes nothing
//   tsx scripts/rederive-variation-statuses.ts --apply    # write, then queue the stock and warehouse syncs
//
// The dry run also works on a database that does not have the own-status column yet. --apply pushes stock to the shop
// through the configured connector. Not run by a deploy.

import { Prisma } from '../app/generated/prisma/client'
import { db } from '../lib/db/index'
import { rederiveChildren } from '../lib/products/status-inheritance'
import { queueWmsDiscontinueSync } from '../lib/domain/wms/product-discontinue'
import { runStatusChangeSideEffects } from '../lib/products/status-change-effects'

const APPLY = process.argv.includes('--apply')

type Row = { parentId: string; parentSku: string; parentStatus: string; sku: string; ownStatus: string; stock: string }

async function main() {
  console.log(`[rederive-variation-statuses] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  // to_jsonb: reads the own status as null where the column does not exist yet.
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT p."id" AS "parentId", p."sku" AS "parentSku", p."lifecycleStatus"::text AS "parentStatus", c."sku" AS "sku",
           COALESCE(to_jsonb(c)->>'ownLifecycleStatus', c."lifecycleStatus"::text) AS "ownStatus",
           COALESCE((SELECT SUM(s."quantity") FROM "stock_levels" s WHERE s."productId" = c."id"), 0)::text AS "stock"
    FROM "products" c
    JOIN "products" p ON p."id" = c."parentId"
    WHERE c."lifecycleStatus"::text <> CASE WHEN p."lifecycleStatus"::text = 'ACTIVE'
      THEN COALESCE(to_jsonb(c)->>'ownLifecycleStatus', c."lifecycleStatus"::text) ELSE p."lifecycleStatus"::text END
    ORDER BY p."sku", c."sku"
  `)

  console.log('parent SKU\tparent status\tvariation SKU\town status\tstock')
  for (const row of rows) console.log([row.parentSku, row.parentStatus, row.sku, row.ownStatus, row.stock].join('\t'))
  console.log(`${rows.length} variation(s), ${rows.filter((row) => Number(row.stock) !== 0).length} with stock`)

  if (!APPLY) {
    console.log('DRY RUN: nothing written. Re-run with --apply to re-derive.')
    return
  }
  let changed = 0
  for (const parentId of new Set(rows.map((row) => row.parentId))) {
    const changes = await db.$transaction(async (tx) => {
      const changed = await rederiveChildren(tx, parentId)
      await queueWmsDiscontinueSync(tx, changed.map((change) => change.id), { warehouse: true })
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
