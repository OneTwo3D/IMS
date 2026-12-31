#!/usr/bin/env tsx
/**
 * Record which order lines imported before IMS stored it sold a gift card, so reports do not count them as sales.
 *
 *   npm run sales:gift-card-lines:backfill                    dry run: reads the shop, prints what would change, writes nothing
 *   npm run sales:gift-card-lines:backfill -- --sku=<SKU>     only the lines with this SKU (one shop read per order)
 *   npm run sales:gift-card-lines:backfill -- --apply         writes `giftCard` (that column only, only where it is empty)
 */
import { config } from 'dotenv'

config({ path: '.env.local' })
config()

async function main() {
  const apply = process.argv.includes('--apply')
  const sku = process.argv.find((arg) => arg.startsWith('--sku='))?.slice('--sku='.length)
  const { backfillGiftCardLines } = await import('../lib/connectors/woocommerce/sync/gift-card-line-backfill')
  const { rows, written } = await backfillGiftCardLines({ apply, sku })
  for (const row of rows) {
    if (row.giftCard === false) continue
    console.log(`order ${row.externalOrderId} line ${row.externalLineItemId} (${row.sku ?? 'no SKU'}): ${row.giftCard ? 'gift card' : `not recorded: ${row.problem ?? 'the shop line has no readable flag'}`}`)
  }
  const cards = rows.filter((row) => row.giftCard === true).length
  const others = rows.filter((row) => row.giftCard === false).length
  console.log(`${rows.length} lines read: ${cards} gift cards, ${others} not, ${rows.length - cards - others} not recorded.`)
  console.log(apply ? `Wrote ${written} lines.` : 'DRY RUN: nothing was written. Run again with --apply to write.')
  if (rows.some((row) => row.problem)) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
