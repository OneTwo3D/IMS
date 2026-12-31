#!/usr/bin/env tsx
/**
 * Fill the shop's refund date on refunds imported before IMS stored it, so reports place them on the day the shop made them.
 *
 *   npm run refunds:shop-date:backfill             dry run: reads the shop, prints what would change, writes nothing
 *   npm run refunds:shop-date:backfill -- --apply  writes `shopRefundedAt` (that column only, only where it is empty)
 */
import { config } from 'dotenv'

config({ path: '.env.local' })
config()

async function main() {
  const apply = process.argv.includes('--apply')
  const { backfillRefundShopDates } = await import('../lib/connectors/woocommerce/sync/refund-shop-date-backfill')
  const { rows, written } = await backfillRefundShopDates({ apply })
  for (const row of rows) {
    console.log(`refund ${row.refundId} (shop ${row.externalOrderId || '-'}/${row.externalRefundId}): recorded ${row.refundedAt.toISOString()}, shop ${row.shopRefundedAt?.toISOString() ?? `not set: ${row.problem}`}`)
  }
  console.log(apply ? `Wrote ${written} of ${rows.length} refunds.` : `DRY RUN: ${rows.filter((row) => row.shopRefundedAt).length} of ${rows.length} refunds would be written. Run again with --apply to write.`)
  if (rows.some((row) => row.problem)) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
