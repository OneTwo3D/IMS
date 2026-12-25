#!/usr/bin/env tsx
//
// One-off, idempotent post-deploy step for the hand-linked status rows the data migration moved (they carry no warehouse state and raised no task).
// For each open row whose order may already be in the warehouse, raises the "stop it in the warehouse system" operator task and records the state on the row.
// Never calls the warehouse or WooCommerce. Needs DATABASE_URL.
//
//   tsx scripts/backfill-hand-linked-warehouse-state.ts --dry-run   # list what would be raised, write nothing (the default)
//   tsx scripts/backfill-hand-linked-warehouse-state.ts --apply     # raise the tasks

import { backfillHandLinkedWarehouseState } from '../lib/connectors/woocommerce/sync/hand-link-backfill'
import { db } from '../lib/db/index'

const APPLY = process.argv.includes('--apply') && !process.argv.includes('--dry-run')

async function main() {
  console.log(`[backfill-hand-linked-warehouse-state] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  const result = await backfillHandLinkedWarehouseState({ apply: APPLY })
  for (const o of result.orders) console.log(`  order ${o.orderId}: ${o.kind} (${o.status}) ${o.inWarehouse ? (o.kind === 'unverified' ? 'IN WAREHOUSE, status not verified: NEEDS A MANUAL CHECK (no task is raised)' : 'IN WAREHOUSE') : 'not in the warehouse'}`)
  console.log(`[backfill-hand-linked-warehouse-state] rows checked ${result.scanned}, in the warehouse ${result.inWarehouse}, tasks raised ${result.raised}, needing a manual check ${result.needsManualCheck}, failed ${result.failed}`)
  if (result.failed > 0) process.exitCode = 1
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => db.$disconnect())
