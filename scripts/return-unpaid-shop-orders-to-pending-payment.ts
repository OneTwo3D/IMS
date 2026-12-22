#!/usr/bin/env tsx
//
// Existing data: imported shop orders that reached ALLOCATED (or sit in PROCESSING) while still UNPAID (paidAt null) and have no shipment are moved back to
// PENDING_PAYMENT, keeping their allocations, with one activity entry per order. All the judgement is in lib/domain/sales/unpaid-order-correction.ts.
//
// Idempotent. Dry-run by default (lists what it would move); pass --apply to write. Requires DATABASE_URL.
//
//   tsx scripts/return-unpaid-shop-orders-to-pending-payment.ts            # dry run
//   tsx scripts/return-unpaid-shop-orders-to-pending-payment.ts --apply    # write
//   --limit <n>                                                            # move at most n orders per run (blocked ones are listed, not counted)

import { db } from '../lib/db/index'
import { correctUnpaidShopOrders } from '../lib/domain/sales/unpaid-order-correction'

const APPLY = process.argv.includes('--apply')
const limitFlag = process.argv.indexOf('--limit')
const LIMIT = limitFlag >= 0 ? Number.parseInt(process.argv[limitFlag + 1] ?? '', 10) : undefined

async function main(): Promise<void> {
  if (LIMIT !== undefined && (!Number.isFinite(LIMIT) || LIMIT <= 0)) throw new Error('--limit needs a positive whole number')
  const result = await correctUnpaidShopOrders(db as never, { apply: APPLY, ...(LIMIT ? { limit: LIMIT } : {}) })
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${result.candidates.length} unpaid shop order(s) in ALLOCATED/PROCESSING with no shipment`)
  for (const c of result.candidates) {
    const skipped = result.skipped.find((s) => s.id === c.id)
    const moved = result.moved.some((m) => m.id === c.id)
    console.log(`  ${c.reference}  ${c.status}  allocations=${c.allocationCount}  ${skipped ? `SKIPPED (${skipped.reason})` : moved ? 'moved to PENDING_PAYMENT' : APPLY ? 'unchanged (no longer eligible)' : 'would move to PENDING_PAYMENT'}`)
  }
  if (!APPLY) console.log('Nothing was written. Re-run with --apply to move them.')
  else console.log(`Moved ${result.moved.length}, skipped ${result.skipped.length}.`)
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1 })
  .finally(() => db.$disconnect())
