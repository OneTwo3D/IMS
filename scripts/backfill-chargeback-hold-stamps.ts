/**
 * One-off: stamp the time of removal holds ahead of a chargeback that were made before holds were stamped.
 *
 * A removal held ahead of a full reversal's chargeback is stamped (activity `payment_removal_held_for_chargeback`) in the transaction that holds it, and that stamp starts the 72-hour stall clock. A hold made
 * between the deploys that introduced the hold and the stamp has no stamp (and, when the removal had no credit note, no withdrawal report either). Its clock then falls back to the waiting removal's own creation
 * time, which can alert early, and a later stamped hold on the same order moves it. This stamps those holds once, at the earliest held removal's creation time (the best evidence there is), and marks the
 * stamp as backfilled, so the alert says "held since no earlier than <date>".
 *
 * Usage:
 *   tsx scripts/backfill-chargeback-hold-stamps.ts [--dry-run] [--apply] [--allow-production]
 *
 * DRY RUN IS THE DEFAULT: without --apply nothing is written (--dry-run is accepted and means the same). Idempotent: an order is re-read under its lock and stamped only while its clock still rests on the
 * fallback, so a re-run (or a hold stamped meanwhile) writes nothing. Runbook: docs/ops/chargeback-hold-stamp-backfill.md.
 */
import { config } from 'dotenv'

// .env MUST load before lib/db is imported (its pool is built from process.env at import time).
config({ path: '.env.local', quiet: true })
config({ quiet: true })

const hasFlag = (name: string) => process.argv.includes(`--${name}`)

async function main() {
  const apply = hasFlag('apply') && !hasFlag('dry-run')
  if (hasFlag('apply') && hasFlag('dry-run')) throw new Error('Pass either --apply or --dry-run, not both')
  if (apply && process.env.NODE_ENV === 'production' && !hasFlag('allow-production')) {
    throw new Error('Refusing to write in production without --allow-production')
  }
  const { db } = await import('../lib/db/index')
  const { planChargebackHoldBackfill, applyChargebackHoldBackfill } = await import('../lib/domain/accounting/chargeback-hold-clock')
  try {
    const items = await planChargebackHoldBackfill(db as never)
    console.log(`holds whose clock rests on the fallback: ${items.length}`)
    for (const i of items.slice(0, 50)) console.log(`  order ${i.orderNumber} (${i.orderId}): stamp at ${i.stampAt.toISOString()}`)
    if (items.length > 50) console.log(`  ... and ${items.length - 50} more`)
    if (!apply) {
      console.log('\ndry run: nothing written. Re-run with --apply to stamp them.')
      return
    }
    const stamped = await applyChargebackHoldBackfill(db as never, items)
    console.log(`\nstamped ${stamped.length} order(s); ${items.length - stamped.length} already had a clock by the time they were re-read.`)
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
